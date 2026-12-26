// Task 53326f79 PR-C migration 1 (20261212030000): the automatic ci-admission takeover page and
// the three public.whimwren_resident_failover_* RPCs are gone. The role-handover RPC call on
// /bindings stays (Owner decision: keep public.whimwren_binding_role_handover_v1 and its caller).
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const bindingsPage = new URL('../app/bindings/page.tsx', import.meta.url);
const failoverPage = new URL('../app/bindings/failover/page.tsx', import.meta.url);
const failoverDir = new URL('../app/bindings/failover/', import.meta.url);

test('the failover takeover page is deleted', () => {
  assert.equal(existsSync(failoverDir), false, 'app/bindings/failover/ must not exist after PR-C');
  assert.equal(existsSync(failoverPage), false, 'app/bindings/failover/page.tsx must not exist after PR-C');
});

test('the bindings page keeps the role handover call and drops the failover entry', () => {
  const source = readFileSync(bindingsPage, 'utf8');
  assert.ok(!/failover/i.test(source), 'no failover entry may remain on /bindings');
  assert.ok(source.includes('whimwren_binding_role_handover_v1'), 'the handover RPC call at the bindings page stays');
});
