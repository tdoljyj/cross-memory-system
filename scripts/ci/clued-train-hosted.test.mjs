// 任务 889bc340（PLAN-cebb0699 方案 B）：hostedBeat 每一步之后把 {step, action, reason, batch, members} 追加写进 GITHUB_STEP_SUMMARY，
// “拍成功但没组批”（#1620 空等 15 分钟）能从摘要直接读到原因。写失败只跳过，不改拍的结论；没设 GITHUB_STEP_SUMMARY 不写。
// 修前：hostedBeat 不写摘要，第一条用例红；护栏两条修前修后都绿。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as hostedEntry from './clued-train-hosted.mjs';
import { openHostedTransport } from './clued-train-hosted.mjs';
import { REPO, REPOSITORY_ID, SOURCE, EXECUTOR, NOW, MEMBERS, boardingRun, world, trainJob, clock }
  from '../../work/actions-hosted-migration/independent-ci-v1/test/train-world.mjs';

// 有候选（队里一个成员）但上车门没过（gitleaks 红）：本拍不组批，停在 NO_FRONT。
async function waitingBeat(env) {
  const w = world({ app: EXECUTOR, members: [MEMBERS[0]] });
  w.boarding.get(MEMBERS[0].headSha).runs = [boardingRun({ gitleaks: 'failure' })];
  const rpc = async (name, input) => {
    if (input.action === 'ci_flaky_pending') return { status: 'ok', pending: [] };
    return w.server(input.command);
  };
  const transport = await openHostedTransport({ rpc, repository: REPO, repositoryId: REPOSITORY_ID, sourceManifestSha256: SOURCE });
  return hostedEntry.hostedBeat({ transport, github: w.github, landing: w.landing, job: trainJob(SOURCE), layerOfPaths: () => 'code',
    clock, executorAppId: EXECUTOR, actions: w.flakyActions, rpc, repository: REPO, log: () => {}, env });
}
const tmp = () => fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'beat-summary-'));

test('一拍 waiting（有候选没组批）：步骤摘要含该步的 step、action、reason、batch、members', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const file = path.join(tmp(), 'summary.md');
  const result = await waitingBeat({ GITHUB_STEP_SUMMARY: file });
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /"step":1/, text);
  for (const key of ['action', 'reason', 'batch', 'members']) assert.match(text, new RegExp(`"${key}"`), text);
  assert.match(text, new RegExp(JSON.stringify(result.stage10)), text);
  assert.equal(text.trim().split('\n').length, result.steps.length, '一步一行');
});

test('摘要文件不可写（路径是目录）：拍的结论不变，不抛', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const dir = tmp();
  const bad = await waitingBeat({ GITHUB_STEP_SUMMARY: dir });
  const none = await waitingBeat({});
  assert.deepEqual([bad.stage10, bad.stage8, bad.reason ?? null], [none.stage10, none.stage8, none.reason ?? null]);
});

test('没设 GITHUB_STEP_SUMMARY：不写任何文件', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const dir = tmp();
  await waitingBeat({});
  assert.deepEqual(fs.readdirSync(dir), []);
});
