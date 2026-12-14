// PR-A review fix (task 51776de0): --workflow never reads or writes the index (the job runs on ubuntu, where the G: path means nothing).
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { fakeTime, prepWorld } from '../fleet/test/publish-fixtures.mjs';
import { main } from '../fleet/publish.mjs';

const jobEnv = { GITHUB_ACTIONS: 'true', GITHUB_TOKEN: 'ghs_job_token', GITHUB_WORKSPACE: 'W' };
async function inJob(env, fn) {
  const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  try { return await fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
}

test('工作流模式：seal --workflow 不读索引，也不因 PUBLISH_INDEX_LACKS_VERSION 失败', async t => {
  const w = await prepWorld(t, { spawnGh: false });
  await w.prep();
  await fs.rm(w.index);   // no index anywhere: the job has none
  w.door.status = 'none';
  const time = fakeTime('2026-11-25T01:00:00Z');
  const workflow = { open: async () => { w.door.status = 'pending'; return {}; } };
  const r = await inJob(jobEnv, () => main(['seal', '--workflow', '--request', w.requestFile],
    { ...w.deps, ghCommand: w.gh, clock: time.clock, sleep: time.sleep, workflow, fleetWorkflow: async () => ({}) }));
  assert.equal(r.status, 'FLEET_ACCEPTANCE_WAITING_OWNER');
  await assert.rejects(fs.stat(w.index), { code: 'ENOENT' });   // and none was written
});

test('工作流模式：--workflow 带 --index 被拒（USAGE）', async t => {
  const w = await prepWorld(t, { spawnGh: false });
  await w.prep();
  for (const sub of [['seal', '--request', w.requestFile], ['prepare', '--commit', 'a'.repeat(40), '--dir', w.d, '--out', w.d]]) {
    await assert.rejects(inJob(jobEnv, () => main([sub[0], '--workflow', '--index', w.index, ...sub.slice(1)], { ...w.deps, ghCommand: w.gh })),
      { code: 'USAGE' }, sub[0]);
  }
});

test('本机发布入口已删：不带 --workflow 的 publish、prepare 返回 USAGE，提示只走 main 推送', async t => {
  const w = await prepWorld(t, { spawnGh: false });
  await w.prep();
  for (const sub of ['publish', 'prepare']) {
    await assert.rejects(main([sub, '--commit', 'a'.repeat(40), '--dir', w.d, '--out', w.d], { ...w.deps, ghCommand: w.gh }),
      e => e.code === 'USAGE' && String(e.message).includes('\u51fa\u5305只走 main 推送'), sub);
  }
});
