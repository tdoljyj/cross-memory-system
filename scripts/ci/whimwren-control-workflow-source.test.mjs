import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {CONTROL_WORKFLOW_FILES,CONTROL_WORKFLOW_SOURCE_PATH,DISPATCHER_CHOICE_SOURCE,RETIRED_CONSUMER_OBSERVER_SOURCE,MERGE_RECONCILE_CONTROL_SOURCE,TRAIN_V2_EXECUTOR_SOURCE,TRAIN_V2_SLOT_SOURCE,
  compileControlWorkflowSource,registeredControlWorkflowSource,registeredControlWorkflowTransition} from './whimwren-control-workflow-source.mjs';
import {roleDefinitionDigest,workflowBlob} from './whimwren-workflow-profile.mjs';
import {verifyReconcileSource} from './whimwren-merge-reconcile-source.mjs';
import { cloudPackageJson } from './cloud-app.mjs'; // Whimwren 改名 B5-T1 过渡：yaml 从实际存在的云端应用目录取

const yaml=createRequire(cloudPackageJson())('yaml');
const root=new URL('../../',import.meta.url),file=DISPATCHER_CHOICE_SOURCE.file;
const load=()=>JSON.parse(fs.readFileSync(new URL('../../'+CONTROL_WORKFLOW_SOURCE_PATH,import.meta.url)));
const text=()=>load().workflows[file].sources.at(-1).source_yaml;
function removeTrainV2(r){
  for(const {file,workflow_blob} of [TRAIN_V2_SLOT_SOURCE,TRAIN_V2_EXECUTOR_SOURCE]){
    r.workflows[file].sources=r.workflows[file].sources.filter(s=>s.workflow_blob!==workflow_blob);
    delete r.roles[file][workflow_blob];
  }
}
const predecessor=r=>r.workflows[file].sources.find(s=>s.source_kind==='legacy_predecessor');
const roleList=definition=>Object.entries(definition.jobs).map(([job_id,definition])=>({job_id,definition_sha256:roleDefinitionDigest(definition),definition}));
const compile=(value=text(),opts={})=>{const r=load();return compileControlWorkflowSource(file,value,{parseYaml:s=>yaml.parse(s),
  accepted_roles:roleList(yaml.parse(value)),source_kind:'dispatcher_choice_successor',predecessor:predecessor(r),...opts});};
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
const digest=v=>createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex');
const sourceResult=(r,s=text(),f=file)=>registeredControlWorkflowSource(r,f,s);
const change={status:'modified',filename:file};

test('exact dispatcher Source adds only the final fixed actor choice and retains its complete original job',()=>{
  const r=load(),old=predecessor(r),head=compile(),before=structuredClone(old.workflow_definition),after=structuredClone(head.workflow_definition);
  const choices=after.on.workflow_dispatch.inputs.workflow.options;
  assert.deepEqual(choices,[...before.on.workflow_dispatch.inputs.workflow.options,DISPATCHER_CHOICE_SOURCE.choice]);
  after.on.workflow_dispatch.inputs.workflow.options=before.on.workflow_dispatch.inputs.workflow.options;
  assert.deepEqual(after,before);
  assert.deepEqual(head.role_digests,old.role_digests);
  assert.deepEqual(head.command_digests,old.command_digests);
  assert.equal(head.workflow_blob,DISPATCHER_CHOICE_SOURCE.workflow_blob);
  assert.equal(head.source_sha256,DISPATCHER_CHOICE_SOURCE.source_sha256);
  assert.equal(head.operation,'extend_dispatcher_choice');
  assert.equal(head.predecessor_blob,'797efcd6218b04b347e0cd55d3352ac70cca2167');
  for(const key of ['execution_authority','dispatch_authority','production_authority','canonical_authority','runner_hook_exception'])assert.equal(head.authority_boundary[key],false);
});

test('the concrete Source, complete role and unchanged route cannot be substituted by structural equivalence',()=>{
  const original=text(),definition=yaml.parse(original);
  const mutations=[
    v=>v.on.workflow_dispatch.inputs.workflow.options.pop(),
    v=>v.on.workflow_dispatch.inputs.workflow.options.push(DISPATCHER_CHOICE_SOURCE.choice),
    v=>v.on.workflow_dispatch.inputs.workflow.options.push('unreviewed-actor.yml'),
    v=>v.on.workflow_dispatch.inputs.workflow.options.reverse(),
    v=>v.on.workflow_dispatch.inputs.workflow.options.splice(0,1),
    v=>v.on.workflow_dispatch.inputs.workflow.options.splice(0,0,v.on.workflow_dispatch.inputs.workflow.options.pop()),
    v=>v.on.workflow_dispatch.inputs.scope.default='project:unreviewed',
    v=>v.on.pull_request={},
    v=>v.jobs.admit['runs-on']=['self-hosted','Windows','X64','clued-controller-windows-v1'],
    v=>v.jobs.admit.permissions={contents:'write'},
    v=>v.jobs.admit.environment='another-environment',
    v=>v.jobs.admit.if='always()',
    v=>v.jobs.admit['timeout-minutes']=6,
    v=>v.jobs.admit.steps.find(s=>s.run?.includes('--mode dispatch-admit')).run+='\nnode arbitrary.mjs',
  ];
  for(const mutate of mutations){const altered=structuredClone(definition);mutate(altered);
    assert.throws(()=>compile(original,{parseYaml:()=>altered,accepted_roles:roleList(altered)}));
  }
  assert.throws(()=>compile(original+'\n'));
  assert.throws(()=>compile(original,{accepted_roles:[]}));
  assert.throws(()=>compile(original,{accepted_roles:[...roleList(definition),...roleList(definition)]}));
  const role=roleList(definition);role[0].definition_sha256='0'.repeat(64);
  assert.throws(()=>compile(original,{accepted_roles:role}));
  assert.throws(()=>compile(original,{source_kind:'controller_successor'}));
});

test('dispatcher choice kind is scoped to its one file and exact legacy predecessor',()=>{
  const r=load(),old=predecessor(r);
  for(const other of Object.keys(CONTROL_WORKFLOW_FILES).filter(f=>f!==file)){
    const entry=r.workflows[other].sources[0];
    assert.throws(()=>compileControlWorkflowSource(other,entry.source_yaml,{parseYaml:()=>entry.workflow_definition,
      accepted_roles:r.roles[other][entry.workflow_blob],source_kind:'dispatcher_choice_successor',predecessor:entry}));
  }
  for(const changed of [null,{...old,workflow_blob:'a'.repeat(40)},{...old,source_kind:'controller_successor'}])assert.throws(()=>compile(text(),{predecessor:changed}));
});

test('catalogue retains all fourteen old Sources, complete FullRoles and every old dependency verbatim',()=>{
  const full=load(),r=structuredClone(full);
  // The new no-predecessor family is tested separately. Keep this immutable
  // seven-file historical catalogue and its original digest unchanged.
  delete r.workflows[MERGE_RECONCILE_CONTROL_SOURCE.file];delete r.roles[MERGE_RECONCILE_CONTROL_SOURCE.file];
  const retirement=r.workflows[RETIRED_CONSUMER_OBSERVER_SOURCE.file];
  retirement.sources=retirement.sources.filter(s=>s.source_kind!=='retired_consumer_observer_successor');
  delete r.roles[RETIRED_CONSUMER_OBSERVER_SOURCE.file][RETIRED_CONSUMER_OBSERVER_SOURCE.workflow_blob];
  removeTrainV2(r);
  const row=r.workflows[file],added=row.sources.filter(s=>s.source_kind==='dispatcher_choice_successor');
  assert.equal(added.length,1);assert.equal(row.sources.length,3);assert.equal(Object.keys(r.workflows).length,7);
  row.sources=row.sources.filter(s=>s.source_kind!=='dispatcher_choice_successor');delete r.roles[file][DISPATCHER_CHOICE_SOURCE.workflow_blob];
  assert.equal(Object.values(r.workflows).reduce((n,row)=>n+row.sources.length,0),14);
  // 登记表的 schema 名改成 whimwren.control-workflow-sources/1（改名 B4），摘要随之更新；其余内容逐字未变。
  assert.equal(digest(r),'f7d1b35eea6ac64d9c3079bad2f7ffb69070fd1b3f370c97357ac11e3bee610d');
  for(const [f,row] of Object.entries(r.workflows))for(const s of row.sources)assert.equal(sourceResult(full,s.source_yaml,f).passed,true,f);
});

test('registered new Source needs exact complete catalogue integrity and never returns execution authority',()=>{
  const r=load(),s=sourceResult(r);assert.equal(s.passed,true);assert.equal(s.profile.source_kind,'dispatcher_choice_successor');
  assert.equal(s.scope,'registered_control_source_only');assert.equal(s.authority_boundary.execution_authority,false);
  for(const mutate of [
    v=>v.workflows[file].sources.find(s=>s.source_kind==='dispatcher_choice_successor').implementation_blobs['scripts/ci/clued-work-admission.mjs']='0'.repeat(40),
    v=>delete v.roles[file][DISPATCHER_CHOICE_SOURCE.workflow_blob],
    v=>v.roles[file][DISPATCHER_CHOICE_SOURCE.workflow_blob][0].definition.steps.reverse(),
    v=>v.workflows[file].sources.push(v.workflows[file].sources[0]),
  ]){const changed=load();mutate(changed);assert.equal(sourceResult(changed).passed,false);}
  assert.equal(sourceResult(r,text()+'\n').passed,false);
});

test('only modified exact legacy to choice successor is a registered transition',()=>{
  const r=load(),old=predecessor(r),head=text();
  assert.equal(registeredControlWorkflowTransition(r,file,head,old.source_yaml,{change}).passed,true);
  for(const mutation of [{...change,status:'added'},{...change,status:'renamed'},
    {...change,filename:'.github/workflows/other.yml'},{...change,previous_filename:'.github/workflows/other.yml'}])
    assert.equal(registeredControlWorkflowTransition(r,file,head,old.source_yaml,{change:mutation}).passed,false);
  for(const [a,b]of [[head,head],[old.source_yaml,head],[head,r.workflows[file].sources.find(s=>s.source_kind==='controller_successor').source_yaml]])
    assert.equal(registeredControlWorkflowTransition(r,file,a,b,{change}).passed,false);
});

test('fixed retirement snapshot authenticates historical objects while the independent registry binds current bytes',()=>{
  const pins=RETIRED_CONSUMER_OBSERVER_SOURCE.implementation_blobs;
  assert.equal(Object.keys(pins).length,28);
  for(const name of ['.github/actions/ci-temporary-storage/check-workflows.mjs',
    '.github/actions/ci-temporary-storage/coverage.json','scripts/ci/clued-handover-native-entry.mjs',
    'config/clued-handover-native-entry-policy.json','scripts/ci/clued-scan-start.mjs'])assert.ok(pins[name],name);
  assert.ok(pins['scripts/ci/clued-work-admission.mjs']);
  assert.ok(pins['.github/workflows/clued-standard-runner-actor-qualification.yml']);
  assert.ok(pins['scripts/runner/qualify-standard-runner-actor.mjs']);
  assert.equal(pins[CONTROL_WORKFLOW_SOURCE_PATH],undefined);
  assert.equal(pins['scripts/ci/clued-control-workflow-source.mjs'],undefined);
  // B7：native617 入口策略的两条 runs-on 路由从 clued 标签改成 whimwren（三个 native617 工作流同一 PR 改标签），
  // 冻结快照仍记旧字节（历史不改）；今天的字节由 native-entry 的 NATIVE617_POLICY 与 check-workflows 的 closure 独立核对。
  // B7 第 3 步：clued-scan-start.mjs 读 App 5368905 的准入检查改成只认新名 whimwren-work-admission，冻结快照仍记旧字节（历史不改）。
  // B8-X：supabase-public-config.ts 的 3 条配置报错改成 Whimwren（URL 和公开 key 的返回行不变），冻结快照仍记旧字节（历史不改）。
  const driftedInB7=new Set(['config/clued-handover-native-entry-policy.json','scripts/ci/clued-scan-start.mjs',
    'apps/clued-cloud/app/supabase-public-config.ts']);
  for(const name of driftedInB7)assert.ok(Object.hasOwn(pins,name),'DRIFTED_IN_B7_NOT_PINNED:'+name);
  // B4 批二：actor 资格工作流已改名到 whimwren-（纯改名、字节不变）。冻结的 implementation_blobs 仍记旧路径（历史不改），
  // 当前字节改在新路径上核对，所以这里的 blob 仍然相等。
  const renamedAway={'.github/workflows/clued-standard-runner-actor-qualification.yml':
    '.github/workflows/whimwren-standard-runner-actor-qualification.yml',
    'apps/clued-cloud/app/supabase-public-config.ts':'apps/whimwren-cloud/app/supabase-public-config.ts'};
  // Whimwren 改名 B4（PR-2）：scripts/ci 里的 clued-* 文件改名到 whimwren-*。冻结快照仍记旧路径（历史不改），当前字节在新路径上核对。
  for(const name of Object.keys(pins)){
    const moved=name.replace(/^(scripts\/ci\/)clued-/,'$1whimwren-');
    if(moved!==name&&!Object.hasOwn(renamedAway,name)&&!fs.existsSync(new URL(name,root))&&fs.existsSync(new URL(moved,root)))renamedAway[name]=moved;
  }
  // Whimwren 改名 B4（PR-2）：这几份的当前字节在本 PR 改了（临时目录名 clued-pycache / clued-wrangler-logs、评估器路径），
  // 冻结快照仍记旧字节（历史不改）；今天的字节由 coverage.json / 各自的注册表独立核对。
  const driftedInB4Pr2=new Set(['.github/actions/ci-temporary-storage/setup.mjs','.github/actions/ci-temporary-storage/setup.py',
    'config/merge-admission-policy.json','scripts/ci/clued-publisher-qualification-source.mjs',
    'scripts/ci/clued-publisher-qualification-sources.json']);
  for(const name of driftedInB4Pr2)assert.ok(Object.hasOwn(pins,name),'DRIFTED_IN_B4_PR2_NOT_PINNED:'+name);
  // B4 批二改了这四个文件的当前字节（改名后的工作流路径、actor 钉住与适配器），冻结快照仍记旧字节（历史不改），
  // 所以这里只断言当前已不是冻结字节；今天的字节由各自的注册表/测试独立核对。
  // B8-Q：批三那三份测试文件不在本冻结快照的 pins 里，列在这里也不会进入下面的循环（死条目），已删掉；
  // 并加断言保证放行名单的每一项都必须是 pins 的键。
  const driftedInB42=new Set(['scripts/ci/clued-handover-native-entry.mjs','scripts/ci/clued-standard-runner-actor-source.mjs',
    'scripts/ci/clued-standard-runner-actor-sources.json','scripts/runner/qualify-standard-runner-actor.mjs']);
  // B8-Q：放行名单只能列冻结快照 implementation_blobs 里真实存在的键；不在 pins 里的条目不会进入下面的循环，是死条目。
  for(const name of driftedInB42)assert.ok(Object.hasOwn(pins,name),'DRIFTED_IN_B42_NOT_PINNED:'+name);
  // B7：actor 资格工作流从未运行、无人调度，已删除（whimwren 改名 B7）。冻结快照仍记它的旧 blob（历史不改），
  // 这里只核对：新旧两个路径都已不存在，历史 blob 仍可从 git 取出且字节相符。
  const retiredInB7=new Set(['.github/workflows/clued-standard-runner-actor-qualification.yml']);
  for(const name of retiredInB7)assert.ok(Object.hasOwn(pins,name),'RETIRED_IN_B7_NOT_PINNED:'+name);
  // External2 退役：native617 入口脚本和策略文件已删除。冻结快照仍记它们的旧 blob（历史不改），同样只核对文件已不在、历史 blob 可取出。
  const retiredExternal2=new Set(['scripts/ci/clued-handover-native-entry.mjs','config/clued-handover-native-entry-policy.json']);
  for(const name of retiredExternal2)assert.ok(Object.hasOwn(pins,name),'RETIRED_EXTERNAL2_NOT_PINNED:'+name);
  // Whimwren 改名 B4（第三轮）：6 台 runner 都是加载器 1.3.0，只读 whimwren-runner-job-started.mjs，旧名逐字节副本已删除。
  // 冻结快照仍记它的旧 blob（历史不改），这里只核对：文件已不在，历史 blob 仍可从 git 取出，且仍是下面钉死的 1.0.2 字节和 sha256。
  const retiredInB4R3=new Set(['scripts/runner/clued-runner-job-started.mjs']);
  for(const name of retiredInB4R3)assert.ok(Object.hasOwn(pins,name),'RETIRED_IN_B4_R3_NOT_PINNED:'+name);
  for(const [name,blob]of Object.entries(pins)){
    if(retiredInB7.has(name)||retiredExternal2.has(name)){
      for(const gone of [name,renamedAway[name]].filter(Boolean))assert.equal(fs.existsSync(new URL(gone,root)),false,gone);
      const historical=execFileSync('git',['cat-file','blob',blob],{cwd:fileURLToPath(root),maxBuffer:4*1024*1024});
      assert.equal(workflowBlob(historical),blob,name);
      continue;
    }
    const historicalPins={
      'scripts/ci/clued-work-admission.mjs':['b6d65b5987aed5442ddb89087950c2c4369644f2','543c1ca9ea4d56cd4c517e9e45ab054bc2ee75795c1140b30161ead3744d5db5'],
      'scripts/ci/clued-merge-slot-ci.mjs':['b26a73bc6e05c4917d236a15e62b5ff01955f7b0','b0bd6da8c83353e74bd82ac8df471ee1f6ee16a2182888a8e5c702f43f5aa235'],
      // 戊′ (PLAN-cicd-endstate-v3-20261130 §2.2) adds the boarding list to the policy loader.
      'scripts/ci/merge-admission-policy.mjs':['a3f6830e0087474d3e36222d12975deb7830c4d3','b3bf3ddb82dd22b61bb1f2e3ca7c10f10b6b4acd8dfbd528ae0e2f557c27c5d3'],
      'scripts/ci/merge-admission-source-producer.mjs':['2f428d400de4dbf0a9feca2bd27269c0dd353033','67667bf45a008c6580f29a2d90466e8fc96c54c75806d8422a2fc47d985c62a7'],
      'scripts/ci/clued-gated-proof-profiles.json':['05650ffd3d4f5c9d8c1cde6aab1668838eaddbd4','0aca06a052b94a0d319595b3b476331eabb1e14ec500d0ae8764a8ef075f4a72'],
      'scripts/ci/clued-gated-proof-role-specs.json':['28a2750730f1d9c9d22759d67acdf7c35985cb5b','c4b86e501a8c4bf1d19b1d34e6e013d528ae69b304a8ebdc2a2693952e194591'],
      'scripts/ci/clued-gated-proof-runtime.mjs':['c7884078fee3afbf98681425982051a87df38ce9','312f7a5a9187007904aadb54b35f3424a73488a84e007253c85a0490dfea49fb'],
      'scripts/ci/clued-production-publisher-source.mjs':['0e3c2d4df3fb2f4ceb6ec8750028e2b046a1a0b6','abbd23c15357fc190ab60cedd98770e47e821dbcc5a0ba83c2fa4f5e3f09081a'],
      'scripts/ci/clued-production-publisher-sources.json':['df10a840de4d00961d9df55103e6c6849fba23fb','e1eea0d0e0580294a92e2a66988ef996ced6c4584d67431222c68c7437a291cf'],
      'scripts/ci/clued-workflow-profile.mjs':['69622ceef577da9e4eb8dab25fed4bdc1cbb50f3','35c93cbe1f0fffc7f020e790eafd732b13ade0b8cda8f0ffb77645075a30f84a'],
      '.github/actions/ci-temporary-storage/check-workflows.mjs':['bd30bbb8527d86a9e3c2bd2aafe07e0eb1a342fc','832ae3eac5a222e9630ca9ff34bb269398a2e284ca3ed9d6e61e870f192bd8fa'],
      '.github/actions/ci-temporary-storage/coverage.json':['12f0ff5aca09df465aa0461d493485c3ed2c65b1','55a88fb58198f079d00c2467867b271d850ad198ee0eb1709db04ae2e109f9be'],
      // Runner hook 1.0.2 (work-handover-native-admission-retry-v1); 1.0.3 admits the first attempt that runs after a late Native admission (defect B).
      'scripts/runner/clued-runner-job-started.mjs':['263c9f53b42c66c385fdb808345170ead9462ccf','c86615e82626ce2e641263a58be470de4fb0397c6fbc32e07d3bfb63c147b912'],
    };
    if(retiredInB4R3.has(name)){
      assert.equal(fs.existsSync(new URL(name,root)),false,name);
      assert.ok(Object.hasOwn(historicalPins,name),'RETIRED_IN_B4_R3_NOT_FROZEN:'+name);
      const [frozenBlob,frozenSha]=historicalPins[name];
      assert.equal(blob,frozenBlob,name);
      const historical=execFileSync('git',['cat-file','blob',blob],{cwd:fileURLToPath(root),maxBuffer:4*1024*1024});
      assert.equal(workflowBlob(historical),blob,name);
      assert.equal(createHash('sha256').update(historical).digest('hex'),frozenSha,name);
      continue;
    }
    const current=fs.readFileSync(new URL(renamedAway[name]??name,root),'utf8');
    if(Object.hasOwn(historicalPins,name)){
      // These fixed objects retain their original bytes and qualification scope.
      // Subsequent consumers are checked independently against today's registry.
      const [frozenBlob,frozenSha]=historicalPins[name];
      assert.equal(blob,frozenBlob,name);
      const historical=execFileSync('git',['cat-file','blob',blob],{cwd:fileURLToPath(root),maxBuffer:4*1024*1024});
      assert.equal(workflowBlob(historical),blob,name);
      assert.equal(createHash('sha256').update(historical).digest('hex'),frozenSha,name);
      assert.notEqual(workflowBlob(current),blob,name);
    }else if(driftedInB42.has(name)||driftedInB7.has(name)||driftedInB4Pr2.has(name)) assert.notEqual(workflowBlob(current),blob,name,name);
    else assert.equal(workflowBlob(current),blob,name);
  }
  const current=verifyReconcileSource(fileURLToPath(root));
  assert.equal(current.executionAuthority,false);assert.equal(current.hostQualification,'separate_required');
});

test('the fleet confirmation release workflow matches its exact registered Source blob',()=>{
  const file='.github/workflows/whimwren-cloud-production-release.yml';
  const publisher=JSON.parse(fs.readFileSync(new URL('scripts/ci/whimwren-production-publisher-sources.json',root),'utf8'));
  const registered=publisher.workflows[file].sources.find(source=>source.source_kind==='fleet_replay_successor');
  // 文件现 blob 等于注册表登记 blob（钉值只在注册表里出现（条目与 roles 键），测试代码不再存副本）。
  assert.equal(workflowBlob(fs.readFileSync(new URL(file,root))),registered.workflow_blob);
});


test('retirement removes only the retired live consumer while preserving the fifteen old Source records',()=>{
  const r=load(),f=RETIRED_CONSUMER_OBSERVER_SOURCE.file,rows=r.workflows[f].sources;
  const historical=structuredClone(r);delete historical.workflows[MERGE_RECONCILE_CONTROL_SOURCE.file];delete historical.roles[MERGE_RECONCILE_CONTROL_SOURCE.file];
  removeTrainV2(historical);
  const head=rows.find(s=>s.source_kind==='retired_consumer_observer_successor');
  const previous=rows.find(s=>s.workflow_blob===RETIRED_CONSUMER_OBSERVER_SOURCE.retired_from_blob);
  assert.equal(Object.values(historical.workflows).reduce((n,x)=>n+x.sources.length,0),16);
  assert.equal(historical.workflows[f].sources.length,4);
  const retiredBytes=execFileSync('git',['cat-file','blob',RETIRED_CONSUMER_OBSERVER_SOURCE.workflow_blob],{cwd:fileURLToPath(root),encoding:'utf8'});
  assert.equal(head.source_yaml,retiredBytes);
  assert.equal(head.operation,'retire_completed_consumer_signal');
  const before=structuredClone(previous.workflow_definition),after=structuredClone(head.workflow_definition);
  const retired=RETIRED_CONSUMER_OBSERVER_SOURCE.removed_workflow;
  assert.equal(before.on.workflow_run.workflows.filter(x=>x===retired).length,1);
  assert.equal(after.on.workflow_run.workflows.includes(retired),false);
  before.on.workflow_run.workflows=before.on.workflow_run.workflows.filter(x=>x!==retired);
  assert.deepEqual(after,before);assert.deepEqual(head.role_digests,previous.role_digests);
  const current=sourceResult(r,head.source_yaml,f);assert.equal(current.passed,true);
  for(const key of ['execution_authority','dispatch_authority','production_authority','canonical_authority','runner_hook_exception'])assert.equal(current.authority_boundary[key],false);
  const removed='.github/workflows/clued-work-handover-qualification-home-linux-01.yml';
  assert.equal(fs.existsSync(new URL(removed,root)),false);
  for(const name of ['whimwren-gated-proof-profiles.json','whimwren-gated-proof-role-specs.json']){
    const active=JSON.parse(fs.readFileSync(new URL('scripts/ci/'+name,root)));
    assert.equal(active.workflows[removed],undefined);
  }
  const coverage=JSON.parse(fs.readFileSync(new URL('.github/actions/ci-temporary-storage/coverage.json',root)));
  assert.equal(coverage.workflows[removed.split('/').at(-1)],undefined);
});

for(const pin of [TRAIN_V2_SLOT_SOURCE,TRAIN_V2_EXECUTOR_SOURCE]){
  test('the train v2 '+pin.job_id+' Source only qualifies the exact Git predecessor and successor',()=>{
    const r=load(),{file,workflow_blob}=pin,rows=r.workflows[file].sources;
    const head=rows.find(s=>s.workflow_blob===workflow_blob);
    const previous=rows.find(s=>s.workflow_blob===head.predecessor_blob);
    const raw=head.source_yaml;
    assert.equal(workflowBlob(raw),workflow_blob);
    assert.equal(fs.existsSync(new URL(file,root)),false,'train v2 已退役，文件不存在');
    assert.deepEqual(yaml.parse(raw),head.workflow_definition);
    const options={parseYaml:yaml.parse,accepted_roles:r.roles[file][workflow_blob],source_kind:head.source_kind};
    assert.deepEqual(compileControlWorkflowSource(file,raw,{...options,predecessor:previous}),head);
    assert.throws(()=>compileControlWorkflowSource(file,raw,{...options,predecessor:{...previous,source_yaml:previous.source_yaml+'\n'}}),/exact train v2 predecessor/);
    const change={filename:file,status:'modified'};
    const check=(base=previous.source_yaml,c=change)=>registeredControlWorkflowTransition(r,file,raw,base,{change:c});
    const transition=check();
    assert.equal(transition.passed,true);
    for(const key of ['execution_authority','dispatch_authority','production_authority','canonical_authority','runner_hook_exception'])
      assert.equal(transition.authority_boundary[key],false,key);
    assert.deepEqual(transition.required_implementation_blobs,pin.implementation_blobs);
    for(const other of rows.filter(s=>s!==previous))assert.equal(check(other.source_yaml).passed,false);
    assert.equal(check(previous.source_yaml+'\n').passed,false);
    assert.equal(check(previous.source_yaml,{...change,status:'renamed'}).passed,false);
    assert.equal(sourceResult(r,raw+'\n',file).passed,false);
    const changed=structuredClone(r);
    changed.roles[file][workflow_blob][0].definition.if='always()';
    assert.equal(sourceResult(changed,raw,file).passed,false);
  });
}

test('retirement transition requires exact actual-main legacy or completion predecessor, modified path and complete unchanged Role',()=>{
  const r=load(),f=RETIRED_CONSUMER_OBSERVER_SOURCE.file,rows=r.workflows[f].sources;
  const head=rows.find(s=>s.source_kind==='retired_consumer_observer_successor');
  const previous=rows.find(s=>s.workflow_blob===RETIRED_CONSUMER_OBSERVER_SOURCE.retired_from_blob);
  const changed={filename:f,status:'modified'};
  const check=(a=head.source_yaml,b=previous.source_yaml,c=changed)=>registeredControlWorkflowTransition(r,f,a,b,{change:c}).passed;
  assert.equal(check(),true);
  const legacy=rows.find(s=>s.source_kind==='legacy_predecessor');
  assert.equal(workflowBlob(legacy.source_yaml),RETIRED_CONSUMER_OBSERVER_SOURCE.legacy_from_blob);
  assert.equal(RETIRED_CONSUMER_OBSERVER_SOURCE.legacy_from_blob,'662dbc3e846311379efa5f081b3cca518a881f74');
  assert.equal(check(head.source_yaml,legacy.source_yaml),true);
  for(const old of rows.filter(s=>s!==previous&&s!==legacy))assert.equal(check(head.source_yaml,old.source_yaml),false);
  assert.equal(check(head.source_yaml,legacy.source_yaml+'\n'),false);
  for(const c of [{...changed,status:'added'},{...changed,status:'renamed'},{...changed,previous_filename:'other.yml'},{...changed,filename:'other.yml'}])assert.equal(check(head.source_yaml,previous.source_yaml,c),false);
  assert.equal(check(head.source_yaml+'\n'),false);
  const base=rows.find(s=>s.source_kind==='legacy_predecessor');
  const compileRetired=(text,definition,roles=roleList(definition))=>compileControlWorkflowSource(f,text,{source_kind:'retired_consumer_observer_successor',predecessor:base,parseYaml:()=>definition,accepted_roles:roles});
  assert.deepEqual(compileRetired(head.source_yaml,head.workflow_definition),head);
  for(const edit of [v=>v.on.workflow_run.workflows.pop(),v=>v.on.workflow_run.workflows.push('other'),v=>v.on.workflow_run.workflows.reverse(),v=>v.on.workflow_run.workflows.push(RETIRED_CONSUMER_OBSERVER_SOURCE.removed_workflow),v=>v.jobs.report.permissions={contents:'write'},v=>v.jobs.report['runs-on']=['self-hosted'],v=>v.jobs.report.steps[0].run='arbitrary',v=>v.on.workflow_dispatch={unreviewed:true}]){
    const definition=structuredClone(head.workflow_definition);edit(definition);
    assert.throws(()=>compileRetired(head.source_yaml,definition));
  }
  assert.throws(()=>compileRetired(head.source_yaml,head.workflow_definition,[]));
  for(const edit of [v=>delete v.roles[f][head.workflow_blob],v=>v.workflows[f].sources.push(head),v=>v.workflows[f].sources.find(x=>x.source_kind==='retired_consumer_observer_successor').implementation_blobs['scripts/ci/clued-work-admission.mjs']='0'.repeat(40)]){
    const altered=structuredClone(r);edit(altered);assert.equal(sourceResult(altered,head.source_yaml,f).passed,false);
  }
});
