// Block G1 (task 1c677eab): pack the shards by the seconds the latest all-green staging run actually measured, not by the
// hand-made scripts/ci/ci-shard-seconds.json. That table has no apps/clued-cloud/** key at all, so migration-verify and
// clued-cloud-tests pack every unit at weight 1 and the batch waits for the one shard that got the slow files (12-02 #1468:
// 15.4 minutes against 4.4, 4.7 and 10.2). Each shard job already prints what its units took (`<id>: file-seconds {...}` per
// file, `<id>: whole-seconds {...}` for a command), and writeShardSeconds turns those lines into a table of medians. This
// script finds the newest push run of the workflow on clued-train/staging whose shard jobs all passed, reads their logs and
// hands the table to the --run-selected entry (the place job of block G2 passes it as CLUED_SHARD_SECONDS_JSON), merged over
// the checked-in table so a key this run did not measure keeps its value.
// An aid that fails only does nothing (FABLE-hosted-win-shard-balance §1.3): no run, a red shard job, an unreadable log or a
// network error gives { table: null, reason }, the selector falls back to the checked-in table and the shard still runs. No
// timeout, retry or size limit of its own: it uses fetch as Node gives it, and never throws out of the exported function.
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readShardSeconds, writeShardSeconds } from './ci-required-selection.mjs';

export const SHARD_SECONDS_BRANCH = 'clued-train/staging';

const apiHeaders = (token) => ({
  Authorization: `Bearer ${token}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
});

// { table, reason }: the table is the checked-in one with this run's measurements written over it (a plain object), or null
// when nothing could be measured, and then reason is the one line that says why. reason on success is `运行 <id>，<n> 个键`.
export async function latestShardSeconds({ repo, workflow, token, fetchImpl = fetch, baseTable, log = console.log }) {
  const none = (reason) => ({ table: null, reason });
  const base = baseTable instanceof Map ? Object.fromEntries(baseTable)
    : baseTable && typeof baseTable === 'object' && !Array.isArray(baseTable) ? baseTable : {};
  try {
    if (!repo || !workflow) return none('缺 GITHUB_REPOSITORY 或 CLUED_SHARD_WORKFLOW，没取实测时长表');
    if (!token) return none('没有 GITHUB_TOKEN，没取实测时长表');
    const api = `https://api.github.com/repos/${repo}`;
    const listed = await fetchImpl(`${api}/actions/workflows/${workflow}/runs?branch=${SHARD_SECONDS_BRANCH}&event=push&status=success&per_page=10`,
      { headers: apiHeaders(token) });
    if (!listed?.ok) return none(`运行列表取不到（HTTP ${listed?.status ?? '?'}），没取实测时长表`);
    const body = await listed.json();
    const runs = (Array.isArray(body?.workflow_runs) ? body.workflow_runs : [])
      .filter((run) => run && Number.isSafeInteger(Number(run.id)))
      .sort((a, b) => (String(a.created_at ?? '') < String(b.created_at ?? '') ? 1 : -1));
    let reason = `近 ${runs.length} 次 ${SHARD_SECONDS_BRANCH} 的全绿运行里没有可用的分片时长，没取实测时长表`;
    for (const run of runs) {
      // The run must really have run the shards, and all of them green: one with a failed shard job is not a measurement.
      let jobs;
      try {
        const response = await fetchImpl(`${api}/actions/runs/${run.id}/jobs?per_page=100`, { headers: apiHeaders(token) });
        if (!response?.ok) {
          reason = `运行 ${run.id} 的作业列表取不到（HTTP ${response?.status ?? '?'}）`;
          continue;
        }
        jobs = await response.json();
      } catch (error) {
        reason = `运行 ${run.id} 的作业列表取不到（${error?.message ?? error}）`;
        continue;
      }
      const shards = (Array.isArray(jobs?.jobs) ? jobs.jobs : []).filter((job) => String(job?.name ?? '').includes('-shard-'));
      if (shards.length === 0) {
        reason = `运行 ${run.id} 没有分片作业`;
        continue;
      }
      if (shards.some((job) => job.conclusion !== 'success')) {
        reason = `运行 ${run.id} 的分片作业没有全绿`;
        continue;
      }
      // The logs land in one temporary directory and go away with it: the table is what comes back.
      const dir = mkdtempSync(path.join(os.tmpdir(), 'clued-shard-seconds-'));
      try {
        const logs = [];
        for (const job of shards) {
          // fetch follows the 302 to the download by itself.
          const response = await fetchImpl(`${api}/actions/jobs/${job.id}/logs`, { headers: apiHeaders(token) });
          if (!response?.ok) throw new Error(`作业 ${job.id} 的日志取不到（HTTP ${response?.status ?? '?'}）`);
          const file = path.join(dir, `${job.id}.log`);
          writeFileSync(file, await response.text());
          logs.push(file);
        }
        const tableFile = path.join(dir, 'ci-shard-seconds.json');
        const written = writeShardSeconds(logs, { file: tableFile, log });
        const measured = readShardSeconds(tableFile);
        if (written !== 0 || measured.table.size === 0) {
          reason = `运行 ${run.id} 的分片日志里没有时长行，没取实测时长表`;
          continue;
        }
        const table = { ...base, ...Object.fromEntries(measured.table) };
        return { table, reason: `运行 ${run.id}，${Object.keys(table).length} 个键` };
      } catch (error) {
        reason = `运行 ${run.id} 的分片日志读不成（${error?.message ?? error}）`;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    return none(reason);
  } catch (error) {
    return none(`没取实测时长表：${error?.message ?? error}`);
  }
}

// The command line, for the place job: GITHUB_REPOSITORY, GITHUB_TOKEN and CLUED_SHARD_WORKFLOW (the workflow file name,
// clued-required-tests.yml or clued-required-tests-windows.yml) say what to read, the checked-in table is the base. With a
// table it appends `shard_seconds=<one line of JSON>` to GITHUB_OUTPUT and prints the run and the key count (with the first
// 12 hex of its sha256); without one it appends `shard_seconds=` (empty) and prints the reason. Both exit 0: the shards fall
// back to the checked-in table, and this script must never be why one does not run.
async function cli(env) {
  const { table, reason } = await latestShardSeconds({
    repo: env.GITHUB_REPOSITORY,
    workflow: env.CLUED_SHARD_WORKFLOW,
    token: env.GITHUB_TOKEN,
    baseTable: Object.fromEntries(readShardSeconds().table),
    log: console.log,
  });
  const json = table ? JSON.stringify(table) : '';
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `shard_seconds=${json}\n`);
  console.log(table
    ? `shard-seconds-latest: ${reason}（摘要 ${createHash('sha256').update(json).digest('hex').slice(0, 12)}）`
    : `shard-seconds-latest: ${reason}`);
}

if (import.meta.main) {
  try {
    await cli(process.env);
  } catch (error) {
    console.log(`shard-seconds-latest: ${error?.message ?? error}`);
  }
}
