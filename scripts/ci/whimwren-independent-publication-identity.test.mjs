import test from 'node:test';
import assert from 'node:assert/strict';
import { makeJobV2 } from '../../work/actions-hosted-migration/independent-ci-v1/src/job-v2.mjs';
import { createHash } from 'node:crypto';
import { APP_ID, CHECKS, STORED_OLD_CHECK_NAMES, makeIndependentPublicationIdentity as make, validateIndependentPublicationIdentity as validate,
  assertIndependentPublicationTarget as bind, independentPublicationExternalId as externalId } from './whimwren-independent-publication-identity.mjs';
const claim = { claim_id: '11111111-2222-4333-8444-555555555555', fence: 4, execution_epoch: 3 };
const controller_id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const job = role => makeJobV2({ repo: 'tdoljyj/cross-memory-system', pr: 937, headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), testSha: 'a'.repeat(40),
  testSha: 'c'.repeat(40), sourceManifestSha256: 'd'.repeat(64), role, createdAt: '2026-10-29T04:00:00Z', attempt: 1 });
const identity = role => make({ job: job(role), claim, controller_id });
const changed = (value, edit) => { const next = structuredClone(value); edit(next); return next; };
test('six real job/3 identities use App536 and finite role/check pairs, without a fabricated Actions run', () => {
  for (const role of Object.keys(CHECKS)) {
    const value = identity(role); assert.deepEqual(validate(value), value); assert.equal(value.app_id, APP_ID);
    assert.equal(value.check_name, CHECKS[role]); assert.equal(Object.hasOwn(value, 'run_id'), false);
    assert.equal(externalId(value, '99999999-8888-4777-8666-555555555555'), `independent-ci:native:v1:${value.job.id}:p99999999-8888-4777-8666-555555555555`);
  }
});
test('head, tested merge, Source, attempt and job contract tampering fail before an effect can be named', () => {
  for (const edit of [v => v.job.headSha = 'e'.repeat(40), v => v.job.testSha = 'e'.repeat(40),
    v => v.job.sourceManifestSha256 = 'e'.repeat(64), v => v.job.attempt = 2,
    v => v.job.contract = 'whimwren.independent-ci.job/2', v => v.run_id = '123']) {
    assert.throws(() => validate(changed(identity('gitleaks'), edit)));
  }
});
test('another publisher App, check role or caller-selected effect key cannot cross the binding', () => {
  for (const edit of [v => v.app_id = 5164952, v => v.check_name = 'trivy', v => v.effect_key = 'e'.repeat(64),
    v => v.publication_key = '99999999-8888-4777-8666-555555555555']) assert.throws(() => validate(changed(identity('gitleaks'), edit)));
});
test('controller replacement does not create fresh spending; scanner and admission generations keep their separate domains', () => {
  for (const role of Object.keys(CHECKS)) {
    const a = identity(role), b = make({ job: job(role), claim, controller_id: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff' });
    assert.equal(a.effect_key, b.effect_key); assert.equal(a.publication_key, b.publication_key);
    const c = make({ job: job(role), claim: { ...claim, execution_epoch: 4 }, controller_id });
    assert.equal(a.effect_key === c.effect_key, ['gitleaks', 'trivy', 'contract-placement'].includes(role));
  }
});
test('current authoritative target must match every claim generation and GitHub subject field', () => {
  const value = identity('control-admission'); const target = { repository: value.job.repo, pr_ref: `${value.job.repo}#937`,
    head_sha: value.job.headSha, base_sha: value.job.baseSha, ...claim };
  assert.deepEqual(bind(value, target), value);
  for (const edit of [v => v.fence++, v => v.execution_epoch++, v => v.claim_id = controller_id,
    v => v.pr_ref = `${value.job.repo}#938`, v => v.base_sha = 'e'.repeat(40), v => v.head_sha = 'e'.repeat(40)]) {
    assert.throws(() => bind(value, changed(target, edit)), /target_changed/);
  }
});
test('identity validation consumes data only and refuses hidden fields or executable accessors', () => {
  let calls = 0; const value = identity('trivy');
  Object.defineProperty(value, 'job', { enumerable: true, get() { calls++; throw Error('must not execute'); } });
  assert.throws(() => validate(value), /identity_invalid/); assert.equal(calls, 0);
  const hidden = identity('trivy'); hidden[Symbol('extra')] = true; assert.throws(() => validate(hidden));
});
// Whimwren rename B7 step 3: a new identity carries the new name. An identity Native already stored under the old name (its effect key
// made from that name; migration 20261219010000 keeps both) still validates, so it can be read back, revoked or drained; nothing else does.
test('B7 rename step 3: new identities carry the new names; a stored old-name identity keeps its own effect key; no other name passes', () => {
  assert.deepEqual({ ...CHECKS }, { 'work-admission': 'whimwren-work-admission', gitleaks: 'gitleaks', trivy: 'trivy',
    'contract-placement': 'contract-placement', 'control-admission': 'whimwren-admission-verified', 'control-merge-slot': 'whimwren-merge-slot' });
  const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
  const digest = v => createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex');
  const stored = (role, name) => {
    const value = identity(role), scanner = ['gitleaks', 'trivy', 'contract-placement'].includes(role);
    const effect = digest({ action: 'native-independent-publication/1', job_id: value.job.id, app_id: APP_ID, check_name: name, ...(scanner ? {} : { claim }) });
    const hex = digest({ action: 'native-independent-publication-key/1', effect_key: effect }).slice(0, 32);
    return { ...value, check_name: name, effect_key: effect,
      publication_key: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` };
  };
  for (const [role, old] of Object.entries(STORED_OLD_CHECK_NAMES)) {
    const now = identity(role), before = stored(role, old);
    assert.deepEqual(validate(stored(role, CHECKS[role])), now, 'the new name hashes the same way');
    assert.deepEqual(validate(before), before, `${old} stored for ${role}`);
    assert.notEqual(before.effect_key, now.effect_key);
    assert.throws(() => validate({ ...before, effect_key: now.effect_key, publication_key: now.publication_key }), /independent_publication_effect_invalid/);
  }
  for (const [role, name] of [['work-admission', 'whimwren-merge-slot'], ['control-merge-slot', 'whimwren-admission-verified'],
    ['gitleaks', 'whimwren-work-admission'], ['work-admission', 'whimwren-work-admission'], ['control-admission', 'whimwren-merge-slot']])
    assert.throws(() => validate(stored(role, name)), /independent_publication_identity_invalid/, `${name} for ${role}`);
});
// Whimwren rename (B4, database contract names): readers take the job/3 contract and the identity schema under either name; the
// job id is the formula under the job's own contract, so a job made under either name keeps its id. A new identity still carries
// the old schema until the switch.
test('rename transition: job/3 and the identity schema are read under either name, written under the old one', async () => {
  const { IDENTITY_SCHEMA, IDENTITY_SCHEMA_NEW, JOB_CONTRACTS } = await import('./whimwren-independent-publication-identity.mjs');
  assert.equal(IDENTITY_SCHEMA, 'whimwren.independent-ci.publication-identity/1');
  assert.equal(IDENTITY_SCHEMA_NEW, 'whimwren.independent-ci.publication-identity/1');
  assert.deepEqual(JOB_CONTRACTS, ['whimwren.independent-ci.job/3', 'whimwren.independent-ci.job/3']);
  assert.equal(identity('gitleaks').schema, IDENTITY_SCHEMA);
  const ids = ['repo', 'pr', 'headSha', 'baseSha', 'testSha', 'sourceManifestSha256', 'role', 'attempt'];
  const renamed = role => { const old = job(role), next = { ...old, contract: 'whimwren.independent-ci.job/3' };
    next.id = createHash('sha256').update(JSON.stringify([next.contract, ...ids.map(k => next[k])])).digest('hex'); return next; };
  for (const role of Object.keys(CHECKS)) {
    const next = renamed(role), value = make({ job: next, claim, controller_id });
    assert.notEqual(next.id, job(role).id);
    assert.deepEqual(validate(value), value);
    assert.deepEqual(validate({ ...value, schema: IDENTITY_SCHEMA_NEW }), { ...value, schema: IDENTITY_SCHEMA_NEW });
    // an id made under one name never passes under the other, nor does a third name
    assert.throws(() => validate(changed(value, v => { v.job.id = job(role).id; })));
    assert.throws(() => validate(changed(identity(role), v => { v.job.contract = 'whimwren.independent-ci.job/3'; })));
    assert.throws(() => validate(changed(identity(role), v => { v.job.contract = 'other.independent-ci.job/3'; })));
    assert.throws(() => validate({ ...value, schema: 'other.independent-ci.publication-identity/1' }));
  }
});
