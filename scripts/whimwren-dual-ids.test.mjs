// B8 新旧并存（Whimwren 改名）：资源中心读侧对 clued.<名> 和 whimwren.<名> 两种协议标识都认；发给云端的请求写新名，
// 本机日志仍写旧名。这里测共用的判断函数、两个不经网络就能测的读侧（每日任务账本、恢复日志），以及用假网络测的
// 写入客户端和续签请求。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { contractIdVariants, isContractId } from '../kernel/policy/resource-center-contract-ids.mjs';
import { parseDailyLedger } from '../kernel/host/resource-center-daily-job.mjs';
import { createResourceCenterProviderAttemptStore, createResourceCenterRecoveryStore } from '../kernel/host/resource-center-recovery-store.mjs';
import { createResourceCenterWriteClient } from '../kernel/host/resource-center-write-client.mjs';
import { callRenewal } from '../kernel/host/resource-center-renewal.mjs';

const UUID_ONE = ['0f8fad5b', 'd9cb', '469f', 'a165', '70867728950e'].join('-');
const UUID_TWO = UUID_ONE.replace(/^0/, '2');
const SHA = 'a'.repeat(64);

test('contract ids: both brand prefixes name the same id, nothing else does', () => {
  assert.deepEqual(contractIdVariants('clued.storage-job-execution/1'), ['clued.storage-job-execution/1', 'whimwren.storage-job-execution/1']);
  assert.deepEqual(contractIdVariants('whimwren.storage-job-execution/1'), ['clued.storage-job-execution/1', 'whimwren.storage-job-execution/1']);
  assert.equal(isContractId('clued.resource-center-write/1', 'clued.resource-center-write/1'), true);
  assert.equal(isContractId('whimwren.resource-center-write/1', 'clued.resource-center-write/1'), true);
  for (const value of ['whimwren.resource-center-write/2', 'other.resource-center-write/1', 'Whimwren.resource-center-write/1',
    'whimwren.', undefined, null, 1]) {
    assert.equal(isContractId(value, 'clued.resource-center-write/1'), false, String(value));
  }
  for (const bad of ['clued.', 'whimwren.', 'storage-job-execution/1', 'beamingface.x/1', null]) {
    assert.throws(() => contractIdVariants(bad), TypeError);
  }
});

test('daily job ledger reads rows written under either brand prefix', () => {
  const row = (contract, state) => JSON.stringify({ contract, job_id: UUID_ONE, request_sha256: SHA, profile_id: 'p', state });
  const jobs = parseDailyLedger(`${row('clued.resource-center-daily-job/1', 'pending')}\n${row('whimwren.resource-center-daily-job/1', 'unreconciled')}\n`);
  assert.equal(jobs.get(UUID_ONE).state, 'unreconciled');
  assert.throws(() => parseDailyLedger(`${row('other.resource-center-daily-job/1', 'pending')}\n`), /DAILY_JOB_JOURNAL_CORRUPT/);
});

test('recovery journal keeps and reads tickets under either brand prefix', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'whimwren-dual-ids-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const journal = path.join(dir, 'recovery.jsonl');
  await fs.writeFile(journal, `${JSON.stringify({ contract: 'whimwren.resource-center-recovery/1', request_key: UUID_ONE })}\n`);
  const store = createResourceCenterRecoveryStore(journal);
  assert.equal((await store.read_recovery(UUID_ONE)).contract, 'whimwren.resource-center-recovery/1');
  const other = '1f8fad5b-d9cb-469f-a165-70867728950e';
  await store.persist_recovery({ contract: 'clued.resource-center-recovery/1', request_key: other });
  assert.equal((await store.read_recovery(other)).contract, 'clued.resource-center-recovery/1');
  await assert.rejects(store.persist_recovery({ contract: 'other.resource-center-recovery/1', request_key: UUID_TWO }), TypeError);

  // The provider attempt store still writes the old name; a new-name attempt passes its check.
  const attempts = path.join(dir, 'attempts.jsonl');
  await fs.writeFile(attempts, '');
  const attemptStore = createResourceCenterProviderAttemptStore(attempts);
  const binding = { request_sha256: SHA, profile_id: 'p', destination_path: 'a/b', operation: 'create' };
  const attempt = { contract: 'whimwren.resource-center-provider-attempt/1', intent_id: UUID_ONE, request_sha256: SHA, provider_file_id: 'f1',
    profile_id: 'p', destination_path: 'a/b', binding, parent_id: 'root', target_kind: 'file' };
  await attemptStore.persist_provider_attempt(attempt);
  const written = JSON.parse((await fs.readFile(attempts, 'utf8')).trim());
  assert.equal(written.contract, 'clued.resource-center-recovery/1');
  assert.equal(written.provider_attempt.contract, 'whimwren.resource-center-provider-attempt/1');
  await assert.rejects(attemptStore.persist_provider_attempt({ ...attempt, intent_id: other, contract: 'other.resource-center-provider-attempt/1' }),
    /RESOURCE_CENTER_PROVIDER_ATTEMPT_INVALID/);
});

test('writer client sends whimwren ids and reads its reply under either spelling', async () => {
  let replyContract;
  const sent = [];
  const client = createResourceCenterWriteClient({
    endpoint: 'https://whimwren.example/v1/resource-center/write', binding_token: `clued_rcw_${'b'.repeat(40)}`,
    resolve_provider_identity: async () => ({ destination_parent_id: 'parent' }), verify_postcondition: async () => ({}),
    persist_recovery: async () => {},
    fetch: async (_url, options) => {
      const body = JSON.parse(options.body);
      sent.push(body);
      return Response.json({ ...body, contract: replyContract, outcome: { status: 'committed', receipt_id: 'r' } });
    },
  });
  const ticket = { contract: 'whimwren.resource-center-recovery/1', request_key: UUID_ONE, request_sha256: SHA };
  for (const contract of ['clued.resource-center-write/1', 'whimwren.resource-center-write/1']) {
    replyContract = contract;
    assert.equal((await client.inspect_recovery(ticket)).status, 'committed');
  }
  for (const contract of ['other.resource-center-write/1', 'whimwren.resource-center-write/2', undefined]) {
    replyContract = contract;
    await assert.rejects(client.inspect_recovery(ticket), /RESOURCE_CENTER_WRITER_RESPONSE_MISMATCH/);
  }
  assert.ok(sent.length === 5 && sent.every(body => body.contract === 'whimwren.resource-center-write/1'));

  // prepare names the authority request it is bound to in the new spelling too.
  replyContract = 'whimwren.resource-center-write/1';
  sent.length = 0;
  await assert.rejects(client.prepare_write({ profile: { profile_id: 'p', profile_version: '1' },
    mutation: { operation: 'create', destination_path: 'a/b' }, binding: { request_sha256: SHA } }), /RESOURCE_CENTER_RESERVATION_DENIED/);
  assert.equal(sent[0].request.action, 'prepare');
  assert.equal(sent[0].request.authority_request.contract, 'whimwren.resource-center-authority/1');
});

test('renewal request is sent as whimwren.resource-center-renewal/1', async () => {
  const request = { action: 'status', request_id: UUID_ONE };
  let body;
  await callRenewal(`clued_rcr_${'a'.repeat(64)}`, request, async (_url, options) => {
    body = JSON.parse(options.body);
    return Response.json({ status: 'active' });
  });
  assert.deepEqual(body, { contract: 'whimwren.resource-center-renewal/1', request });
});
