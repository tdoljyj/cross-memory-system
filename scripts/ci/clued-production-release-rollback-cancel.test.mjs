import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
const text=fs.readFileSync(new URL('../../.github/workflows/whimwren-cloud-production-release.yml',import.meta.url),'utf8');
// The rollback condition's own `if:` line (between its name and the next step). Task 57445713: the release job's step that
// hands the rollback to the rollback job keeps it; the rollback job runs on that step's output.
const at=text.indexOf('- name: Hand the Worker rollback to the rollback job');
const block=at<0?'':text.slice(at,text.indexOf('\n      - name:',at+1));
const condition=/\n\s+if: (.*)/.exec(block)?.[1];
// Evaluate the condition for a job state; only the functions and operators this condition uses are supported.
function runs({status,mode='release',versions='success',first='success'}){
  assert.ok(condition,'the rollback step has an if condition');
  const expr=condition.replace(/^\s*\$\{\{|\}\}\s*$/g,'');
  const js=expr.replace(/\bfailure\(\)/g,'$f').replace(/\bcancelled\(\)/g,'$c').replace(/\bsuccess\(\)/g,'$s').replace(/\balways\(\)/g,'true')
    .replace(/inputs\.mode/g,'$m').replace(/steps\.worker_versions\.outcome/g,'$v').replace(/steps\.first_deploy\.outcome/g,'$d');
  assert.doesNotMatch(js.replace(/\$[fcsmvd]\b/g,''),/[A-Za-z_.]+\(|steps\.|inputs\./,js);
  return Boolean(new Function('$f','$c','$s','$m','$v','$d',`return (${js});`)(status==='failure',status==='cancelled',status==='success',mode,versions,first));
}
test('取消或超时取消时，改过版本的运行也回滚 Workers',()=>{
  for(const mode of ['deploy','release']){
    for(const first of ['success','failure','cancelled']){
      assert.equal(runs({status:'failure',mode,first}),true,`failure ${mode} ${first}`);
      assert.equal(runs({status:'cancelled',mode,first}),true,`cancelled ${mode} first_deploy=${first}`);
    }
  }
});
test('回滚只在本次确实改过版本时执行',()=>{
  for(const status of ['failure','cancelled']){
    assert.equal(runs({status,first:'skipped'}),false,`${status}: first deploy never ran`);
    assert.equal(runs({status,versions:'failure'}),false,`${status}: versions not recorded`);
    assert.equal(runs({status,versions:'skipped'}),false,`${status}: versions skipped`);
    for(const mode of ['preflight','backup','migrate']) assert.equal(runs({status,mode}),false,`${status}: mode ${mode}`);
  }
  assert.equal(runs({status:'success'}),false,'a successful run never rolls back');
});
