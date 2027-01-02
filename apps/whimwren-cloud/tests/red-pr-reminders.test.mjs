// The red PR reminder next to an answer (task 8b5b3ef4 1a; worker/red-pr-reminders.ts).
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  redPrRemindersEnabled, readRedPrReminders, redPrReminderLine, withRedPrReminders,
  RED_PR_REMINDERS_RPC, RED_PR_REMINDERS_OAUTH_TOOL,
} from '../worker/red-pr-reminders.ts';

test('the feature gate reads like the other feature gates', () => {
  for (const on of ['1', 'true', 'ON', 'enabled']) assert.equal(redPrRemindersEnabled({ WHIMWREN_RED_PR_REMINDERS_V1: on }), true);
  for (const off of [undefined, '', '0', 'false', 'maybe']) assert.equal(redPrRemindersEnabled({ WHIMWREN_RED_PR_REMINDERS_V1: off }), false);
  assert.equal(RED_PR_REMINDERS_RPC, 'whimwren_red_pr_reminders_v1');
  assert.equal(RED_PR_REMINDERS_OAUTH_TOOL, 'whimwren_red_pr_reminders');
});

test('only an ok answer with active true comes back', async () => {
  assert.equal(await readRedPrReminders('caller-a', async () => ({ status: 'error' }), 1_000), null);
  assert.equal(await readRedPrReminders('caller-b', async () => ({ status: 'ok', active: false, red_pr_reminders: [] }), 1_000), null);
  const answer = await readRedPrReminders('caller-c', async () => ({ status: 'ok', active: true, red_pr_reminders: [{ pr_ref: 'o/r#1' }] }), 1_000);
  assert.deepEqual(answer, { status: 'ok', active: true, red_pr_reminders: [{ pr_ref: 'o/r#1' }] });
});

test('a failed read adds nothing', async () => {
  assert.equal(await readRedPrReminders('caller-d', async () => { throw new Error('down'); }, 1_000), null);
});

test('active false goes quiet for a minute, then asks again', async () => {
  let reads = 0;
  const read = async () => { reads++; return { status: 'ok', active: false }; };
  await readRedPrReminders('caller-e', read, 1_000);
  await readRedPrReminders('caller-e', read, 30_000);
  assert.equal(reads, 1);
  await readRedPrReminders('caller-e', read, 61_001);
  assert.equal(reads, 2);
});

test('one line per red PR, five at most, fix first', () => {
  assert.equal(redPrReminderLine(null), null);
  assert.equal(redPrReminderLine({ kind: 'fix' }), null);
  assert.equal(redPrReminderLine({ pr_ref: 'o/r#7', kind: 'fix', lease_live: false, reasons: ['tests', 'x'.repeat(90)] }),
    'o/r#7：要修（认领租约已过期）（tests、' + 'x'.repeat(79) + '…）');
  assert.equal(redPrReminderLine({ pr_ref: 'o/r#8', kind: 'formality', lease_live: true, reasons: ['head_not_authorized'] }),
    'o/r#8：差手续（head_not_authorized）');
});

test('the reminder folds into an answer and never into an error', () => {
  const reminders = { active: true, red_pr_reminders: [{ pr_ref: 'o/r#7', kind: 'fix', lease_live: true, reasons: ['tests'] }] };
  const folded = withRedPrReminders({ status: 'ok', value: 1 }, reminders);
  assert.deepEqual(folded, { status: 'ok', value: 1, red_pr_reminders: '有红 PR 待处理：\no/r#7：要修（tests）' });
  assert.equal(withRedPrReminders({ error: 'no' }, reminders).red_pr_reminders, undefined);
  assert.deepEqual(withRedPrReminders({ status: 'ok' }, null), { status: 'ok' });
  assert.deepEqual(withRedPrReminders({ status: 'ok' }, { active: false, red_pr_reminders: [] }), { status: 'ok' });
  // An answer that already carries it keeps its own.
  assert.deepEqual(withRedPrReminders({ red_pr_reminders: 'mine' }, reminders), { red_pr_reminders: 'mine' });
  // Active true but no rows adds nothing.
  assert.deepEqual(withRedPrReminders({ status: 'ok' }, { active: true, red_pr_reminders: [] }), { status: 'ok' });
});