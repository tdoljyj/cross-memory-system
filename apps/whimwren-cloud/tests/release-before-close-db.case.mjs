// Decision 0fa0ae92 (Tasks c9b20c37, c214ea7b): release first, then close the Task. Run by
// work-claims-release-pr-open-db.test.mjs, on its database and with its helpers.
import assert from 'node:assert/strict';

export async function releaseBeforeClose(t, { user, admin, ref, sha, uuid, call, committed, task, claim, row, authorize, seen, release, binding, lifecycle }) {
  const version = async id => Number((await admin.query('select version from public.whimwren_memories where id=$1', [id])).rows[0].version);
  const status = async id => (await admin.query('select lifecycle_status s from public.whimwren_memories where id=$1', [id])).rows[0].s;
  const close = async (id, extra = {}, who = 'holder') => call(who, 'whimwren_record_mutate', {
    operation: 'close', id, base_version: await version(id), record_type: 'task', record_schema_version: 1, lifecycle_status: 'completed',
    scope: 'global', idempotency_key: uuid(), authority: 'observed', confidence_reason: 'fixture', mutation: { closure_summary: 'fixture' }, ...extra });
  const ownerCancel = { lifecycle_status: 'cancelled', authority: 'user_explicit', user_confirmed: true };
  const renew = async (r, extra = {}) => call('holder', 'whimwren_work_renew_v1', { scope: 'global', claim_id: r.claim.claim_id,
    fence: r.claim.fence, lease_version: (await row(r)).lease_version, lease_key: r.lease_key, progress_ref: 'fixture:' + uuid(), ...extra });
  const expire = r => admin.query("update whimwren_private.work_claims_v1 set issued_at=issued_at-interval '1 day',expires_at=clock_timestamp()-interval '1 second' where claim_id=$1", [r.claim.claim_id]);
  // Refused: the code, everything that holds the Task, a next step; the Task stays open and nothing is written.
  const refused = async (id, claims, prs, extra, who) => {
    const receipts = async () => Number((await admin.query("select count(*) n from public.whimwren_audit_receipts where user_id=$1", [user])).rows[0].n);
    const before = [await version(id), await receipts()];
    const r = await close(id, extra, who);
    assert.deepEqual([r.status, r.error_code], ['rejected', 'task_close_open_work']);
    assert.deepEqual(r.claims.map(c => c.claim_id), claims.map(c => c.claim.claim_id));
    assert.deepEqual(r.open_prs, prs);
    assert.ok(r.next_step);
    assert.deepEqual([await version(id), await receipts()], before);
    assert.equal(await status(id), 'active');
    return r;
  };

  await t.test('1. a live claim: refused for its holder and for another connection; the same key closes after the release', async () => {
    const id = await task(), r = await claim(id), idempotency_key = uuid();
    const answer = await refused(id, [r], [], { idempotency_key });
    assert.equal(answer.claims[0].expires_at !== null && answer.claims[0].holder_label === 'release-pr-open fixture', true);
    await refused(id, [r], [], {}, 'other');
    committed(await release(r));
    committed(await close(id, { idempotency_key }));
    assert.equal(await status(id), 'completed');
  });
  await t.test('2. a draining claim still holds the Task', async () => {
    const id = await task(), r = await claim(id);
    committed(await release(r, 'draining'));
    await refused(id, [r], []);
  });
  await t.test('3. an expired claim that no call has marked yet does not hold the Task', async () => {
    const id = await task(), r = await claim(id);
    await expire(r);
    assert.equal((await row(r)).status, 'ACTIVE');
    committed(await close(id));
  });
  await t.test('4. an open pull request holds the Task, with and without a claim, until it ends', async () => {
    const id = await task(), r = await claim(id), head = sha();
    committed(await authorize(r, head, 301)); await seen(301, head);
    await refused(id, [r], [ref(301)]);
    await expire(r);
    await refused(id, [], [ref(301)]);
    await lifecycle([{ pr_number: 301, state: 'merged', merge_sha: 'e'.repeat(40) }]);
    assert.equal(await binding(301), 'merged');
    committed(await close(id));
  });
  await t.test('4b. a pull request number the CI never saw does not hold the Task forever; the close names it', async () => {
    const id = await task(), r = await claim(id);
    committed(await authorize(r, sha(), 99999));
    assert.equal(await binding(99999), 'unknown');
    await refused(id, [r], [ref(99999)]);
    await expire(r);
    assert.deepEqual(committed(await close(id)).still_open.open_prs, [ref(99999)]);
  });
  await t.test('5. a Task that was never claimed, and records of other types, close as before', async () => {
    committed(await close(await task()));
    const note = committed(await call('holder', 'whimwren_record_mutate', { operation: 'create', record_type: 'note', record_schema_version: 1,
      lifecycle_status: 'active', scope: 'global', idempotency_key: uuid(), authority: 'observed', confidence_reason: 'fixture', source_refs: [],
      source_unavailable_reason: 'fixture', mutation: { title: uuid(), content: 'fixture', type_fields: { note_kind: 'log' }, relations: {} } })).target_refs[0].id;
    committed(await close(note, { record_type: 'note', lifecycle_status: 'archived' }));
  });
  await t.test('6. only the Owner cancelling closes at once and lists what is still open; the claim then gets nothing more', async () => {
    const id = await task(), r = await claim(id), head = sha();
    committed(await authorize(r, head, 302)); await seen(302, head);
    await refused(id, [r], [ref(302)], { lifecycle_status: 'cancelled' });
    await refused(id, [r], [ref(302)], { authority: 'user_explicit', user_confirmed: true });
    const unconfirmed = await close(id, { ...ownerCancel, user_confirmed: false });
    assert.deepEqual([unconfirmed.status, unconfirmed.still_open], ['rejected', undefined]);
    assert.equal(await status(id), 'active');
    const done = committed(await close(id, ownerCancel));
    assert.deepEqual([done.still_open.open_prs, done.still_open.claims.map(c => c.claim_id)], [[ref(302)], [r.claim.claim_id]]);
    const before = await row(r);
    for (const answer of [await renew(r), await authorize(r, sha(), 302), await authorize(r, sha())]) {
      assert.deepEqual([answer.status, answer.error_code], ['rejected', 'work_claim_task_closed']);
      assert.deepEqual(answer.open_prs.map(p => p.pr_ref), [ref(302)]);
      assert.ok(answer.next_step);
    }
    assert.deepEqual(await row(r), before);
    await lifecycle([{ pr_number: 302, state: 'closed' }]);
    assert.deepEqual([(await row(r)).status, (await row(r)).released_by], ['RELEASED', 'pr_end']);
  });
  await t.test('7. the Owner cancelling a Task without a pull request: the next renewal is refused, the release works', async () => {
    const id = await task(), r = await claim(id);
    const done = committed(await close(id, ownerCancel));
    assert.deepEqual(done.still_open.open_prs, []);
    assert.equal((await call('other', 'whimwren_work_renew_v1', { scope: 'global', claim_id: r.claim.claim_id, fence: 1, lease_version: 1,
      progress_ref: 'fixture:other' })).error_code, 'work_claim_not_holder');
    assert.equal((await renew(r)).error_code, 'work_claim_task_closed');
    committed(await release(r, 'abandoned'));
  });
  await t.test('8. renewals and authorizations of an open Task are unchanged, and a cancellation with nothing open says nothing', async () => {
    const r = await claim(await task());
    committed(await renew(r));
    committed(await authorize(r, sha()));
    assert.equal((await renew(r, { fence: 99 })).error_code, 'work_claim_fence_mismatch');
    assert.equal(Object.hasOwn(committed(await close(await task(), ownerCancel)), 'still_open'), false);
  });
  await t.test('9. the resume list: claimed, no live claim, still open, not updated for 7 days; oldest five and the total', async () => {
    const read = async () => (await call('holder', 'whimwren_work_claims_active_v1', { scope: 'global' })).tasks_left_open;
    const age = (id, days) => admin.query("update public.whimwren_memories set updated_at=clock_timestamp()-make_interval(days=>$2) where id=$1", [id, days]);
    assert.equal(await read(), null);
    const left = [];
    for (let i = 0; i < 6; i += 1) { const id = await task(); committed(await release(await claim(id))); await age(id, 20 - i); left.push(id); }
    const dropped = await task(), lapsed = await claim(dropped), head = sha();
    committed(await authorize(lapsed, head, 303)); await seen(303, head); await expire(lapsed); await age(dropped, 30);
    // Not listed: never claimed, still claimed, updated within 7 days, closed.
    await age(await task(), 40);
    const held = await task(); await claim(held); await age(held, 40);
    const fresh = await task(); committed(await release(await claim(fresh))); await age(fresh, 6);
    const closed = await task(); committed(await release(await claim(closed))); committed(await close(closed)); await age(closed, 40);
    const list = await read();
    assert.equal(list.total_count, 7);
    assert.deepEqual(list.tasks.map(x => x.id), [dropped, ...left.slice(0, 4)]);
    assert.deepEqual(list.tasks.map(x => x.open_prs), [[ref(303)], [], [], [], []]);
    assert.equal(list.tasks[1].version, await version(left[0]));
    // An update takes a Task off the list for 7 days.
    committed(await call('holder', 'whimwren_record_mutate', { operation: 'update', id: left[0], base_version: await version(left[0]), record_type: 'task',
      record_schema_version: 1, lifecycle_status: 'active', scope: 'global', idempotency_key: uuid(), authority: 'observed',
      confidence_reason: 'fixture', mutation: { content: 'still to do: one step' } }));
    assert.deepEqual([(await read()).total_count, (await read()).tasks.some(x => x.id === left[0])], [6, false]);
  });
}
