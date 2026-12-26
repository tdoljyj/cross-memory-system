import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ensureDir, readJson, writeNew } from '../../src/store.mjs';
import { admitFleetRelease, checksOf, insist, insistEach, RELEASE_OWNER } from './release-admission.mjs';
import { INTERFACES_LABEL, missingMigrations, releaseRequirements, requirementsDigest, SNAPSHOT_LABEL } from './release-migrations.mjs';

const workflow = 'whimwren-cloud-production-release.yml';
const workflowPath = `.github/workflows/${workflow}`;
const runKey = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const runTitle = (mode, key) => `fleet-release-${mode}-${key}`;
const validId = id => Number.isSafeInteger(id) && id > 0;
const sha = /^[0-9a-f]{40}$/;
const pollMs = 5_000;
const readinessMs = 60_000;

// The ring item shapes, identical to the join's five rings (publish.mjs): PASS / REFUSED{code,detail} / NOT_JUDGED{because}.
const RING_PASS = Object.freeze({ status: 'PASS' });
const ringRefused = e => ({ status: 'REFUSED', code: e?.code ?? null, ...(e?.detail !== undefined ? { detail: e.detail } : {}),
  ...(e?.code ? {} : { message: String(e?.message ?? e).slice(0, 300) }) });
const ringNotJudged = because => ({ status: 'NOT_JUDGED', because });

// The preflight run replays the previous sealed package against this commit before anything is migrated (a failed replay fails
// that run, so nothing is migrated) and records the result for the seal transaction. The release that brings the evidence table
// cannot record it before migrating, so one more preflight run replays and records it after the migration.
export async function reconcileFleetRelease(release) {
  // Never throws for a judged outcome: each ring carries its own verdict and the caller reports them all at once.
  // Any unexpected error leaves every ring unjudged (because 'admission': nothing of production was read past it).
  const rings = {}, evidence = { requirementsSha256: null, readRunId: null, migrationRunId: null, interfaceRunId: null, dispatched: null };
  // An admit failure is the admission ring's own refusal: nothing of production is read past it (framework 2.6 part 2).
  const admit = async options => {
    try { await release.admit(options); return true; }
    catch (error) {
      rings.admission = ringRefused(error);
      rings['previous-interfaces'] = ringNotJudged('admission');
      rings.migrations = ringNotJudged('admission');
      return false;
    }
  };
  if (!(await admit())) return { rings, evidence };
  rings.admission = RING_PASS;
  let requirements;
  try { requirements = await release.requirements(); }
  catch (error) {
    // The migration plan itself is unreadable: the migrations ring owns that refusal (ruling 1: code before phase).
    rings.migrations = ringRefused(error);
    rings['previous-interfaces'] = ringNotJudged('migrations');
    return { rings, evidence };
  }
  evidence.requirementsSha256 = requirementsDigest(requirements);
  let first;
  try { first = await release.read(requirements); }
  catch (error) {
    // FLEET_MIGRATION_INCOMPLETE belongs to the migrations ring wherever it appears; any other read refusal is
    // the replay's own and leaves the migrations it would have read unjudged (ruling item 2 invariant 3).
    if (error?.code === 'FLEET_MIGRATION_INCOMPLETE') {
      rings.migrations = ringRefused(error);
      rings['previous-interfaces'] = ringNotJudged('migrations');
    } else {
      rings['previous-interfaces'] = ringRefused(error);
      rings.migrations = ringNotJudged('previous-interfaces');
    }
    return { rings, evidence };
  }
  evidence.readRunId = first.runId;
  // "Ledger readable, missing N, no migrate dispatched because the replay failed": the replay's own refusal is the
  // previous-interfaces ring, while the migrations ring is really judged (ruling item 1 / T1a).
  const replayRefused = first.failed ?? (first.recorded === undefined
    ? (first.interfaces?.error ?? { code: 'FLEET_PREVIOUS_INTERFACES_READBACK_REFUSED', detail: { id: first.runId } }) : null);
  const ledger = first.migrations ?? (first.snapshot ? { value: first } : null);
  if (!ledger?.value) {
    rings['previous-interfaces'] = replayRefused ? ringRefused(replayRefused) : RING_PASS;
    rings.migrations = ledger?.error ? ringRefused(ledger.error) : ringNotJudged('previous-interfaces');
    return { rings, evidence };
  }
  let missing;
  try { missing = missingMigrations(requirements, ledger.value.snapshot); }
  catch (error) {
    // The snapshot line is there but inconsistent: the migrations ring is really judged, not left unjudged.
    rings.migrations = ringRefused(error);
    rings['previous-interfaces'] = replayRefused ? ringRefused(replayRefused) : first.recorded ? RING_PASS : ringNotJudged('migrations');
    return { rings, evidence };
  }
  evidence.dispatched = [];
  if (replayRefused) {
    // A failed replay forbids dispatching migrate (unchanged rule), so the known missing rows stay unapplied.
    rings['previous-interfaces'] = ringRefused(replayRefused);
    rings.migrations = missing.length ? ringRefused({ code: 'FLEET_MIGRATION_INCOMPLETE', detail: { missing, dispatched: [] } }) : RING_PASS;
    return { rings, evidence };
  }
  rings['previous-interfaces'] = first.recorded ? RING_PASS : ringNotJudged('migrations');
  let interfaceRunId = first.recorded ? first.runId : null;
  if (missing.length) {
    if (!(await admit())) return { rings, evidence };
    let applied;
    try {
      applied = await release.migrate(missing, requirements);
      if (applied?.error) applied = { thrown: applied.error };
      else applied.remaining = missingMigrations(requirements, applied.snapshot);
    } catch (error) { applied = { thrown: error }; }
    evidence.dispatched = missing;
    if (applied.thrown) {
      rings.migrations = ringRefused(applied.thrown);
      if (!first.recorded) rings['previous-interfaces'] = ringNotJudged('migrations');
      return { rings, evidence };
    }
    evidence.migrationRunId = applied.runId;
    if (applied.remaining.length) {
      rings.migrations = ringRefused({ code: 'FLEET_MIGRATION_INCOMPLETE', detail: { missing: applied.remaining, dispatched: missing } });
      if (!first.recorded) rings['previous-interfaces'] = ringNotJudged('migrations');
      return { rings, evidence };
    }
    rings.migrations = RING_PASS;
    if (interfaceRunId === null) {
      if (!(await admit())) return { rings, evidence };
      let again;
      try { again = await release.read(requirements); }
      catch (error) {
        if (error?.code === 'FLEET_MIGRATION_INCOMPLETE') {
          rings.migrations = ringRefused(error);
          rings['previous-interfaces'] = ringNotJudged('migrations');
        } else rings['previous-interfaces'] = ringRefused(error);   // the migration applied: its ring stays PASS
        return { rings, evidence };
      }
      let left;
      try { left = missingMigrations(requirements, again.snapshot); }
      catch (error) {
        rings.migrations = ringRefused(error);
        rings['previous-interfaces'] = ringNotJudged('migrations');
        return { rings, evidence };
      }
      if (left.length) {
        rings.migrations = ringRefused({ code: 'FLEET_MIGRATION_INCOMPLETE', detail: { missing: left, dispatched: missing } });
        rings['previous-interfaces'] = ringNotJudged('migrations');
        return { rings, evidence };
      }
      if (again.recorded) { interfaceRunId = again.runId; rings['previous-interfaces'] = RING_PASS; }
      else rings['previous-interfaces'] = ringRefused({ code: 'FLEET_PREVIOUS_INTERFACES_NOT_RECORDED' });
    }
  } else rings.migrations = RING_PASS;
  if (interfaceRunId === null) rings['previous-interfaces'] = ringRefused({ code: 'FLEET_PREVIOUS_INTERFACES_NOT_RECORDED' });
  // The last freshness gate, only on a judged success. Nothing is dispatched after it, so main may have moved on while the runs
  // ran: the commit must still be main's or one of its ancestors (task 976a131c). The admits above stay exact: each precedes a dispatch.
  else if (!(await admit({ behind: true }))) return { rings, evidence };
  evidence.interfaceRunId = interfaceRunId;
  return { rings, evidence };
}

export function fleetReleaseWorkflow({ repository, commit, runGh, pause = sleep, keyOf = randomUUID,
  requirements = releaseRequirements, publisherStateDirectory = path.join(homedir(), '.whimwren-fleet-publisher', 'migration-attempts') }) {
  const base = `repos/${repository}/actions`;
  const dispatchPath = `${base}/workflows/${workflow}/dispatches`;
  const subject = { repository, commit };
  let attempt;
  // Every GitHub call of the reconcile goes through the one executor (publish.mjs's runGh, PLAN-9a53e7c8 §3.1): a read that drops
  // is asked again inside its budget, and only what is still unreadable after that is FLEET_RELEASE_GITHUB_UNREADABLE.
  // 拒绝带上现场（任务 9a53e7c8）：命令前 3 段、退出码、stderr 末 300 字、执行器的 attempts 和 kind，不必重跑就能看出为何停。
  const call = async (args, code = 'FLEET_RELEASE_GITHUB_UNREADABLE') => {
    const command = args.slice(0, 3).join(' ');
    let result;
    try { result = await runGh(args, 30_000); } catch (error) {
      insist(false, code, { command, message: String(error?.message ?? error).slice(-300) });
    }
    insist(result?.status === 0, code, { command, exit: result?.status ?? null, stderr: String(result?.stderr ?? '').slice(-300),
      ...(result?.attempts !== undefined ? { attempts: result.attempts } : {}),
      ...(result?.classification?.kind ? { kind: result.classification.kind } : {}) });
    return result.stdout;
  };
  const json = async (args, code) => {
    const raw = await call(args, code);
    try { return JSON.parse(raw); } catch { insist(false, code ?? 'FLEET_RELEASE_GITHUB_UNREADABLE'); }
  };
  const api = endpoint => json(['api', endpoint, '--hostname', 'github.com']);
  const dispatch = async (mode, key, missing = []) => {
    const inputs = { mode, expected_release_sha: commit, fleet_release_run: key, ...(missing.length && { migrations: missing.join(',') }) };
    const result = await json(['api', '--method', 'POST', '-H', 'X-GitHub-Api-Version: 2026-03-10', dispatchPath, '--hostname', 'github.com', '-f', 'ref=main',
      ...Object.entries(inputs).flatMap(([name, value]) => ['-f', `inputs[${name}]=${value}`])], 'FLEET_MIGRATION_DISPATCH_UNKNOWN')
      .catch(async error => {
        if (error?.code !== 'FLEET_MIGRATION_DISPATCH_UNKNOWN') throw error;
        // 派发结果不明：按 runTitle(mode, key) 查回（PLAN-9a53e7c8 §3.2），查到就是这次派出的运行
        const listed = await api(`${base}/workflows/${workflow}/runs?branch=main&event=workflow_dispatch&per_page=100`);
        const matches = (listed?.workflow_runs ?? []).filter(run => run.display_title === runTitle(mode, key));
        insist(matches.length === 1 && validId(matches[0].id), 'FLEET_MIGRATION_DISPATCH_UNKNOWN', { key, found: matches.length });
        return { workflow_run_id: String(matches[0].id) };
      });
    insist(validId(result?.workflow_run_id), 'FLEET_MIGRATION_DISPATCH_UNKNOWN', { key });
    return result.workflow_run_id;
  };
  // 运行主体逐项判定（任务 9d29171f）：返回不符的行，空即绑定；wait() 只在终拒时抛 { id, checks }。
  const changed = 'FLEET_MIGRATION_RUN_SUBJECT_CHANGED';
  const bound = (run, id, mode, key) => checksOf([
    [run?.id === id, changed, 'id', run?.id, id],
    [run?.path === workflowPath, changed, 'path', run?.path, workflowPath],
    [run?.display_title === runTitle(mode, key), changed, 'display_title', run?.display_title, runTitle(mode, key)],
    [run?.event === 'workflow_dispatch', changed, 'event', run?.event, 'workflow_dispatch'],
    [run?.run_attempt === 1, changed, 'run_attempt', run?.run_attempt, 1],
    [run?.head_branch === 'main', changed, 'head_branch', run?.head_branch, 'main'],
    [run?.head_sha === commit, changed, 'head_sha', run?.head_sha, commit],
    [run?.repository?.full_name === repository, changed, 'repository.full_name', run?.repository?.full_name, repository],
    [run?.head_repository?.full_name === repository, changed, 'head_repository.full_name', run?.head_repository?.full_name, repository],
    [run?.actor?.login === RELEASE_OWNER, changed, 'actor.login', run?.actor?.login, RELEASE_OWNER],
    [run?.triggering_actor?.login === RELEASE_OWNER, changed, 'triggering_actor.login', run?.triggering_actor?.login, RELEASE_OWNER],
  ]);
  // 头不符这一行分过时与篡改（任务 9d29171f）：best-effort 读 compare/<commit>...<head>，'ahead' 即运行头是候选的后代——main 在准入
  // 与派发之间前进了（过时）；其他关系记为头变更。读失败只是不分类（relation 为 null），拒绝不变，也不新增拒绝。
  const classified = (run, checks) => Promise.all(checks.map(async row => {
    if (row.field !== 'head_sha') return row;
    const head = run?.head_sha;
    const relation = typeof head === 'string' && sha.test(head)
      ? await api(`repos/${repository}/compare/${commit}...${head}`).then(answer => answer?.status ?? null, () => null) : null;
    return { ...row, code: relation === 'ahead' ? 'FLEET_RELEASE_MAIN_ADVANCED' : 'FLEET_MIGRATION_RUN_HEAD_CHANGED', relation };
  }));
  // No poll count or wall-clock cap of its own: a bound run is followed until it completes, and its jobs' own timeout-minutes
  // end it (the preflight is the hosted Windows replay job, then the release job; task 976a131c PR-2). A run that never
  // becomes readable is still refused after readinessMs.
  const wait = async (id, mode, key, { newlyDispatched = false } = {}) => {
    // 读没有副作用（任务 ff0d17f6；PLAN-delivery-workflow-gh-transient-20261205 §4.1）：一次读失败当作这一拍没读到，在已有的
    // 60 秒就绪窗口内下一拍再读；明确拒绝（主体变更）仍立即停，刚派出时的主体不符也仍只等到就绪窗口结束。
    // 窗口按“已经等过的时长”累计判定（不读真实时钟），所以假 pause 的用例也能按时到期，循环一定有上限。
    let readyLeft = newlyDispatched ? readinessMs : null;
    let unreadableLeft = null;
    for (;;) {
      let delay = pollMs;
      try {
        const run = await api(`${base}/runs/${id}`);
        const checks = bound(run, id, mode, key);
        if (checks.length) {
          // 主体不符：就绪窗口内照旧下一拍再读；窗口外（或已绑定过）终拒，这时才分类头不符那一行。
          if (readyLeft === null || readyLeft <= 0) insist(false, changed, { id, checks: await classified(run, checks) });
          delay = Math.min(pollMs, readyLeft);
        } else {
          readyLeft = null;
          unreadableLeft = null;
          if (run.status === 'completed') return run;
        }
      } catch (error) {
        if (error.code === 'FLEET_RELEASE_GITHUB_UNREADABLE') {
          if (unreadableLeft === null) unreadableLeft = readinessMs;
          if (unreadableLeft <= 0) insist(false, 'FLEET_MIGRATION_RUN_UNRESOLVED', { id, key });
          delay = Math.min(pollMs, unreadableLeft);
        } else {
          if (readyLeft === null || readyLeft <= 0) throw error;
          delay = Math.min(pollMs, readyLeft);
        }
      }
      await pause(delay);
      if (unreadableLeft !== null) unreadableLeft -= delay;
      if (readyLeft !== null) readyLeft -= delay;
    }
  };
  // 运行刚完成时 gh 可能还拿不到日志（log not found）：与 wait() 同一规则，读不到只当这一拍没读到，在就绪窗口内每 pollMs 重读，
  // 窗口用完照旧抛；其他拒绝立即抛（任务 9a53e7c8，D:/w/tmp/DIAG-9a53e7c8-runlog-ready-20261209.md）。
  const readLog = async id => {
    for (let left = readinessMs; ; left -= pollMs) {
      try { return await call(['run', 'view', String(id), '--repo', `github.com/${repository}`, '--attempt', '1', '--log']); }
      catch (error) { if (error?.code !== 'FLEET_RELEASE_GITHUB_UNREADABLE' || left <= 0) throw error; }
      await pause(Math.min(pollMs, left));
    }
  };
  // One log line, one result item; a line that is absent, duplicated or does not match this run is that item's own refusal.
  // A failed run still contributes both items (the plan's section 3.2: the run conclusion no longer gates reading the log).
  // 逐项报全（任务 9d29171f）：valid(parsed) 返回 [ok, 字段, 实际, 期望] 行。
  const itemOf = (log, label, id, valid) => {
    const code = `FLEET_${label === SNAPSHOT_LABEL ? 'MIGRATION' : 'PREVIOUS_INTERFACES'}_READBACK_REFUSED`;
    const item = rows => {
      const checks = checksOf(rows.map(([ok, field, actual, expected]) => [ok, code, field, actual, expected]));
      return checks.length ? { error: { code, detail: { id, checks } } } : null;
    };
    const lines = log.split(/\r?\n/).filter(line => line.includes(`${label} `));
    if (lines.length !== 1) return item([[false, 'lines', lines.length, 1]]);
    let parsed;
    try { parsed = JSON.parse(lines[0].split(`${label} `)[1]); } catch { return item([[false, 'json', 'unparseable', 'json']]); }
    return item([[parsed?.commit === commit, 'commit', parsed?.commit, commit], [parsed?.runId === String(id), 'runId', parsed?.runId, String(id)],
      ...valid(parsed ?? {})]) ?? { value: parsed };
  };
  const readResult = async (mode, id, key, plan) => {
    const run = await wait(id, mode, key, { newlyDispatched: true });
    const log = await readLog(id);
    const failed = run.conclusion === 'success' ? null
      : { code: 'FLEET_MIGRATION_RUN_FAILED', detail: { id, mode, conclusion: run.conclusion } };
    // The migration-ledger snapshot line: its own item even when the run failed.
    const migrations = itemOf(log, SNAPSHOT_LABEL, id, parsed => [[parsed.requirementsSha256 === requirementsDigest(plan), 'requirementsSha256',
      parsed.requirementsSha256, requirementsDigest(plan)]]);
    if (mode !== 'preflight') return failed ? { error: failed } : migrations.value ? { runId: migrations.value.runId, snapshot: migrations.value.snapshot }
      : { error: migrations.error };
    // The same run's replay line, recorded or not (the evidence table may not exist yet): its own item too.
    const interfaces = itemOf(log, INTERFACES_LABEL, id, parsed => [
      [/^[0-9a-f]{64}$/.test(parsed.migrationsSha256 ?? ''), 'migrationsSha256', parsed.migrationsSha256, '64 lowercase hex'],
      [typeof parsed.recorded === 'boolean', 'recorded', parsed.recorded, 'boolean']]);
    return { runId: String(id), conclusion: run.conclusion, failed, migrations, interfaces,
      ...(migrations.value ? { snapshot: migrations.value.snapshot } : {}),
      ...(interfaces.value ? { recorded: interfaces.value.recorded } : {}) };
  };

  const code = 'FLEET_MIGRATION_JOURNAL_REFUSED';
  const persist = async (file, value) => {
    try { await writeNew(file, value); } catch (error) { insist(false, code, error.code); }
  };
  const readRecord = async file => {
    try { return (await readJson(file)).value; }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      insist(false, code, error.code);
    }
  };
  const readPriorAttempt = async plan => {
    const digest = requirementsDigest(plan);
    const directory = path.join(publisherStateDirectory, ...repository.split('/'), commit, digest);
    await ensureDir(directory);
    const slots = (await fs.readdir(directory)).flatMap(name => {
      const match = /^([1-9][0-9]*)\.json$/.exec(name);
      return match ? [Number(match[1])] : [];
    }).sort((a, b) => a - b);
    insist(slots.every((slot, index) => slot === index + 1), 'FLEET_MIGRATION_JOURNAL_REFUSED');
    const last = slots.length;
    if (last) {
      // 逐项报全（任务 9d29171f），detail.file 指明是哪份记录。
      const markerFile = path.join(directory, `${last}.json`);
      const marker = await readRecord(markerFile);
      const missing = Array.isArray(marker?.missing) ? marker.missing : [];
      const ordered = plan.filter(row => missing.includes(row.file)).map(row => row.file).join(',');
      insistEach(code, [
        [runKey.test(marker?.key), code, 'key', marker?.key, 'run key (uuid)'],
        [marker?.commit === commit, code, 'commit', marker?.commit, commit],
        [marker?.repository === repository, code, 'repository', marker?.repository, repository],
        [marker?.requirementsSha256 === digest, code, 'requirementsSha256', marker?.requirementsSha256, digest],
        [Array.isArray(marker?.missing) && marker.missing.length > 0, code, 'missing',
          Array.isArray(marker?.missing) ? `${marker.missing.length} files` : marker?.missing, 'non-empty array'],
        [ordered === missing.join(','), code, 'missing order', missing.join(','), ordered],
      ], { file: markerFile });
      const recordedFile = path.join(directory, `${last}.run.json`);
      const recorded = await readRecord(recordedFile);
      let id;
      if (recorded) {
        insistEach(code, [
          [recorded.key === marker.key, code, 'key', recorded.key, marker.key],
          [validId(recorded.id), code, 'id', recorded.id, 'positive safe integer'],
        ], { file: recordedFile });
        id = recorded.id;
      } else {
        const list = await api(`${base}/workflows/${workflow}/runs?branch=main&head_sha=${commit}&event=workflow_dispatch&per_page=100`);
        const matches = list?.workflow_runs?.filter(run => run.display_title === runTitle('migrate', marker.key));
        insist(matches?.length === 1 && validId(matches[0].id), 'FLEET_MIGRATION_RUN_UNRESOLVED', { key: marker.key });
        id = matches[0].id;
      }
      const run = await wait(id, 'migrate', marker.key);
      insist(typeof run.conclusion === 'string' && run.conclusion.length > 0,
        'FLEET_MIGRATION_RUN_UNRESOLVED', { id, key: marker.key });
    }
    return { directory, slot: last + 1, digest };
  };

  return {
    admit: options => admitFleetRelease({ api, ...subject, ...options }),
    requirements: () => requirements(commit),
    read: async plan => {
      insist((await api('user'))?.login === RELEASE_OWNER, 'FLEET_RELEASE_PUBLISHER_REFUSED');
      attempt = await readPriorAttempt(plan);
      const key = keyOf();
      return readResult('preflight', await dispatch('preflight', key), key, plan);
    },
    migrate: async (missing, plan) => {
      const key = keyOf();
      insistEach(code, [
        [attempt?.digest === requirementsDigest(plan), code, 'requirementsSha256', attempt?.digest, requirementsDigest(plan)],
        [runKey.test(key), code, 'key', key, 'run key (uuid)'],
      ], { file: attempt ? path.join(attempt.directory, `${attempt.slot}.json`) : null });
      const { directory, slot, digest } = attempt;
      // The create-only, flushed marker is shared by every build on this publisher.
      // If the POST reply is lost, later calls can only rediscover this run by name.
      await persist(path.join(directory, `${slot}.json`), { ...subject, requirementsSha256: digest, key, missing });
      const id = await dispatch('migrate', key, missing);
      await persist(path.join(directory, `${slot}.run.json`), { key, id });
      return readResult('migrate', id, key, plan);
    },
  };
}
