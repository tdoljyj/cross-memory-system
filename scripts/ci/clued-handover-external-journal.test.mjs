import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {assertIdleSelectionPolicy} from './clued-handover-external-journal.mjs';

const OLD_IDLE='clued-handover-disposable-idle.yml', NEW_IDLE='whimwren-handover-disposable-idle.yml';
const OLD_QUALIFIER='clued-handover-external-qualification.yml', NEW_QUALIFIER='whimwren-handover-external-qualification.yml';
// 现役 config 里的 valid_until 已过期（B4 批三复审第六节 D），这里只换时钟相关字段来验证名称断言。
const profile=()=>{
  const p=JSON.parse(fs.readFileSync(new URL('../../config/clued-handover-external-profile.json',import.meta.url),'utf8'));
  p.valid_until='2099-01-01T00:00:00Z';
  return p;
};

test('idle selection policy accepts the current whimwren workflow names (B8-Q)',()=>{
  const p=profile();
  assert.equal(p.idle_selection_policy.workflow,NEW_IDLE);
  assert.equal(p.fixture_idle_workflow,NEW_IDLE);
  assert.equal(p.qualifier_workflow,NEW_QUALIFIER);
  const policy=assertIdleSelectionPolicy(p);
  assert.equal(policy.workflow,NEW_IDLE);
});

test('idle selection policy still accepts the legacy clued workflow names',()=>{
  const p=profile();
  p.idle_selection_policy={...p.idle_selection_policy,workflow:OLD_IDLE};
  p.fixture_idle_workflow=OLD_IDLE;
  p.qualifier_workflow=OLD_QUALIFIER;
  const policy=assertIdleSelectionPolicy(p);
  assert.equal(policy.workflow,OLD_IDLE);
});

test('idle selection policy rejects any other workflow name',()=>{
  const p=profile();
  p.idle_selection_policy={...p.idle_selection_policy,workflow:'other.yml'};
  p.fixture_idle_workflow='other.yml';
  assert.throws(()=>assertIdleSelectionPolicy(p));
  const q=profile();
  q.qualifier_workflow='other.yml';
  assert.throws(()=>assertIdleSelectionPolicy(q));
});
