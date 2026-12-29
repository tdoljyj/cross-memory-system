import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {compilePublisherSource,registeredPublisherSource,registeredPublisherTransition,
  PUBLISHER_SOURCE_SCHEMA,PUBLISHER_LABELS,PUBLISHER_JOB_CONDITION,PUBLISHER_PROBE_LABELS,PUBLISHER_PROBE_CONDITION,PUBLISHER_QUALIFY_CONDITION} from './whimwren-production-publisher-source.mjs';
import {roleDefinitionDigest,workflowBlob} from './whimwren-workflow-profile.mjs';
import {workflowJobs,gateFindings} from './whimwren-work-admission.mjs';
import { cloudPackageJson } from './cloud-app.mjs'; // Whimwren 改名 B5-T1 过渡：yaml 从实际存在的云端应用目录取
const yaml=createRequire(cloudPackageJson())('yaml');
const parseYaml=text=>{const d=yaml.parseDocument(text,{uniqueKeys:true});if(d.errors.length)throw d.errors[0];return d.toJS({maxAliasCount:0});};
const file='.github/workflows/whimwren-cloud-production-release.yml';
const registry=()=>JSON.parse(fs.readFileSync(new URL('./whimwren-production-publisher-sources.json',import.meta.url),'utf8'));
const source=(kind='gated_successor')=>registry().workflows[file].sources.find(s=>s.source_kind===kind);
const roles=text=>{const value=parseYaml(text);return Object.keys(value.jobs).sort().map(job_id=>({job_id,definition_sha256:roleDefinitionDigest(value.jobs[job_id])}));};

test('publisher Source: locked YAML compilation reproduces full registered bytes and independent roles',()=>{
  const r=registry();
  for(const p of r.workflows[file].sources) {
    assert.deepEqual(compilePublisherSource(file,p.source_yaml,{parseYaml,accepted_roles:r.roles[file][p.workflow_blob],source_kind:p.source_kind,operation:p.operation}),p);
    assert.equal(registeredPublisherSource(r,file,p.source_yaml).passed,true);
  }
  // Whimwren rename B4-2: the two historical sources keep the old release environment; the current fleet source is the new one.
  assert.equal(source('legacy_predecessor').workflow_definition.jobs.release.environment,'whimwren-release');
  assert.equal(source('gated_successor').workflow_definition.jobs.release.environment,'whimwren-release');
  assert.equal(source('fleet_replay_successor').workflow_definition.jobs.release.environment,'whimwren-release');
  const before=source('legacy_predecessor'),after=source();
  assert.deepEqual(before.workflow_definition.jobs.release.steps,after.workflow_definition.jobs.release.steps);
  assert.deepEqual(before.command_digests,after.command_digests,'existing production commands are retained');
  assert.deepEqual(gateFindings(after.source_yaml,before.source_yaml,{registeredPublisherTransition:true}),[]);
  assert.equal(registeredPublisherTransition(r,file,after.source_yaml,before.source_yaml).passed,true);
});

test('publisher Source: raw Git CRLF, whitespace, Unicode and unknown objects cannot borrow a registered LF identity',()=>{
  const r=registry(),p=source();
  for(const text of [p.source_yaml.replaceAll('\n','\r\n'),p.source_yaml+'\n',p.source_yaml+'# changed \u2603\n']) {
    assert.notEqual(workflowBlob(text),p.workflow_blob);
    assert.equal(registeredPublisherSource(r,file,text).passed,false);
  }
  assert.equal(registeredPublisherSource(r,'.github/workflows/unrelated.yml',p.source_yaml).passed,false);
  assert.equal(registeredPublisherSource(r,file,p.source_yaml,{repository:'other/repo'}).passed,false);
  assert.equal(registeredPublisherTransition(r,file,p.source_yaml,null).passed,false);
  assert.equal(registeredPublisherTransition(r,file,p.source_yaml,p.source_yaml).passed,false);
});

test('publisher Source: missing, duplicate, revoked, wrong digest and unrelated role registrations fail closed',()=>{
  const p=source();
  for(const mutate of [r=>r.schema='unrecognized',r=>r.default_branch='feature',r=>r.extra=true,
    r=>r.workflows[file].registration_status='revoked',r=>r.workflows[file].sources.push(structuredClone(p)),
    r=>r.workflows[file].sources.find(s=>s.gated).source_sha256='0'.repeat(64),
    r=>r.workflows[file].sources.find(s=>s.gated).source_yaml+='\n',
    r=>r.workflows[file].sources.find(s=>s.gated).purpose='unrelated',
    r=>r.workflows[file].sources.find(s=>s.gated).operation='install_workflow',
    r=>r.workflows[file].sources.find(s=>s.gated).workflow_definition.jobs.release.steps=[],
    r=>r.roles[file][p.workflow_blob][0].definition_sha256='0'.repeat(64),
    r=>r.roles[file][p.workflow_blob][0].job_id='other',r=>delete r.roles[file][p.workflow_blob],
    r=>r.roles[file][p.workflow_blob].push(structuredClone(r.roles[file][p.workflow_blob][0]))]) {
    const r=registry();mutate(r);assert.equal(registeredPublisherSource(r,file,p.source_yaml).passed,false);
  }
});

test('publisher compiler: dispatch-only, exact one-shot route, Owner/main gate and production environment are mandatory',()=>{
  const p=source(),original=p.workflow_definition;
  for(const mutate of [v=>v.on.pull_request={},v=>delete v.on.workflow_dispatch,
    v=>v.jobs.release['runs-on']=['self-hosted','Linux','X64'],v=>v.jobs.release['runs-on']='ubuntu-24.04',
    v=>v.jobs.release['runs-on'][4]="${{ inputs.runner }}",v=>v.jobs.release.if='true',
    v=>v.jobs.release.needs=[],v=>v.jobs.release.environment='unrestricted',
    v=>v.jobs.release.strategy={matrix:{os:['a','b']}},v=>v.jobs.release.uses='other.yml',
    v=>v.jobs.extra={steps:[]},v=>v.jobs.release['timeout-minutes']=46,
    v=>v.permissions.actions='write']) {
    const v=structuredClone(original);mutate(v);
    const accepted_roles=Object.keys(v.jobs).sort().map(job_id=>({job_id,definition_sha256:roleDefinitionDigest(v.jobs[job_id])}));
    assert.throws(()=>compilePublisherSource(file,p.source_yaml,{parseYaml:()=>v,accepted_roles}));
  }
  assert.throws(()=>compilePublisherSource(file,p.source_yaml,{parseYaml,accepted_roles:[]}));
  assert.throws(()=>compilePublisherSource('toString',p.source_yaml,{parseYaml,accepted_roles:roles(p.source_yaml)}));
});

// Migrate on main (Task 7ed7aa16, PLAN-migrate-on-merge-20261201 §1.4): the fleet release may also be called by
// whimwren-migrate-on-main.yml; a push call is admitted for migrate, and (task 57445713, PLAN-57445713-3c-open §B3) for deploy
// or release on the caller's first attempt only; a dispatch still needs the Owner.
const MIGRATE_ON_MAIN_CONDITION="github.ref == 'refs/heads/main' && ((github.event_name == 'workflow_dispatch' && github.actor == github.repository_owner && github.triggering_actor == github.repository_owner) || (github.event_name == 'push' && (inputs.mode == 'migrate' || ((inputs.mode == 'deploy' || inputs.mode == 'release') && github.run_attempt == '1'))))";
const FLEET_RELEASE_CONDITION='!cancelled() && '+MIGRATE_ON_MAIN_CONDITION;
test('publisher compiler: the fleet release is dispatched by the Owner or called on main for migrate, deploy or release, nothing else',()=>{
  const p=source('fleet_replay_successor'),original=p.workflow_definition;
  assert.deepEqual(Object.keys(original.on).sort(),['workflow_call','workflow_dispatch']);
  assert.deepEqual(original.on.workflow_call,{inputs:{mode:{type:'string',required:true},migrations:{type:'string',default:''},
    fleet_release_run:{type:'string',default:''}},secrets:{WHIMWREN_PRODUCTION_BACKUP_KEY:{required:true},
    WHIMWREN_ATTESTATION_DATABASE_URL_V2:{required:true},WHIMWREN_MIGRATION_DATABASE_URL:{required:true},
    WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2:{required:false},WHIMWREN_DB_GATEWAY_TOKEN_NEXT:{required:false}}});
  // Task 976a131c PR-2: the release job also runs after a skipped or failed replay job, never after a cancellation.
  assert.equal(String(original.jobs.release.if).replace(/\s+/g,' ').trim(),FLEET_RELEASE_CONDITION);
  const compile=v=>compilePublisherSource(file,p.source_yaml,{parseYaml:()=>v,source_kind:'fleet_replay_successor',
    accepted_roles:Object.keys(v.jobs).sort().map(job_id=>({job_id,definition_sha256:roleDefinitionDigest(v.jobs[job_id])}))});
  assert.equal(compile(structuredClone(original)).source_kind,'fleet_replay_successor');
  const without=(x,text)=>x.replace(text,'');
  for(const mutate of [v=>v.on.push={branches:['main']},v=>v.on.schedule=[{cron:'0 * * * *'}],v=>v.on.pull_request={},
    v=>delete v.on.workflow_dispatch,v=>v.on.workflow_call.inputs.expected_release_sha={type:'string',default:''},
    v=>v.on.workflow_call.inputs.mode.default='migrate',
    // The deploy token is optional, so the migrate call need not pass it: required, or not declared, is refused.
    v=>v.on.workflow_call.secrets.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2={required:true},
    v=>delete v.on.workflow_call.secrets.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2,
    // Whimwren rename B8: the staged gateway token is optional too; required is refused.
    v=>v.on.workflow_call.secrets.WHIMWREN_DB_GATEWAY_TOKEN_NEXT={required:true},
    v=>delete v.on.workflow_call.secrets.WHIMWREN_MIGRATION_DATABASE_URL,
    v=>v.jobs.release.if=FLEET_RELEASE_CONDITION.replace("(github.event_name == 'push' && (inputs.mode == 'migrate' || ((inputs.mode == 'deploy' || inputs.mode == 'release') && github.run_attempt == '1')))","(github.event_name == 'push')"),
    v=>v.jobs.release.if=without(FLEET_RELEASE_CONDITION,"github.ref == 'refs/heads/main' && "),
    v=>v.jobs.release.if=FLEET_RELEASE_CONDITION.replace("github.event_name == 'push'","github.event_name == 'schedule'"),
    v=>v.jobs.release.if=without(FLEET_RELEASE_CONDITION,"github.event_name == 'workflow_dispatch' && "),
    v=>v.jobs.release.if=FLEET_RELEASE_CONDITION.replace("inputs.mode == 'migrate'","inputs.mode != ''"),
    // Task 57445713: deploy and release only on the first attempt, only by push, and a dispatch only by the Owner.
    v=>v.jobs.release.if=without(FLEET_RELEASE_CONDITION," && github.run_attempt == '1'"),
    v=>v.jobs.release.if=FLEET_RELEASE_CONDITION.replace("(inputs.mode == 'migrate' || ((inputs.mode == 'deploy' || inputs.mode == 'release') && github.run_attempt == '1'))","inputs.mode != ''"),
    v=>v.jobs.release.if=FLEET_RELEASE_CONDITION.replace("(inputs.mode == 'deploy' || inputs.mode == 'release')","inputs.mode != ''"),
    v=>v.jobs.release.if=without(FLEET_RELEASE_CONDITION," && github.actor == github.repository_owner && github.triggering_actor == github.repository_owner"),
    v=>v.jobs.release.if=without(FLEET_RELEASE_CONDITION," && github.triggering_actor == github.repository_owner")]) {
    const v=structuredClone(original);mutate(v);
    assert.notDeepEqual(v,original,'each mutation changes the source');
    assert.throws(()=>compile(v),/unregistered publisher Source/);
  }
  // Whimwren rename B4-2: 现行 source（fleet）的 release 作业严格要新环境 whimwren-release，与 rollback 作业同口径；
  // 写回旧名 whimwren-release 被拒（只有两条历史 source 还接受旧名）。
  const oldEnvironment=structuredClone(original);oldEnvironment.jobs.release.environment='whimwren-release';
  assert.throws(()=>compile(oldEnvironment),/unregistered publisher Source: production environment/);
  const currentEnvironment=structuredClone(original);currentEnvironment.jobs.release.environment='whimwren-release';
  assert.equal(compile(currentEnvironment).source_kind,'fleet_replay_successor');
});

test('publisher compiler: a synthetic qualification source cannot acquire an environment or Secrets',()=>{
  // Synthetic code-only fixture: no canary or production runner is registered.
  const qualifyFile='.github/workflows/whimwren-production-publisher-qualification.yml';
  const gate=workflowJobs(source().source_yaml).find(j=>j.name==='admission-gate').lines.join('\n');
  const text=`name: Qualification fixture\non:\n  workflow_dispatch:\n    inputs:\n      admission_run_id:\n        required: true\n        type: string\n      mode:\n        required: true\n        type: choice\n        options: [host-principal-probe, success, failure, cancel]\npermissions:\n  contents: read\njobs:\n${gate}\n  host-principal-probe:\n    needs: admission-gate\n    if: >-\n      ${PUBLISHER_PROBE_CONDITION}\n    runs-on: ${JSON.stringify(PUBLISHER_PROBE_LABELS)}\n    timeout-minutes: 5\n    steps:\n      - name: Synthetic Host probe\n        run: 'true'\n  qualify:\n    needs: admission-gate\n    if: >-\n      ${PUBLISHER_QUALIFY_CONDITION}\n    runs-on: ${JSON.stringify(PUBLISHER_LABELS)}\n    timeout-minutes: 12\n    steps:\n      - name: Synthetic canary\n        run: 'true'\n`;
  const qualificationRoles=roles;
  const accepted_roles=qualificationRoles(text),p=compilePublisherSource(qualifyFile,text,{parseYaml,accepted_roles});
  const r={schema:PUBLISHER_SOURCE_SCHEMA,repository:'tdoljyj/cross-memory-system',default_branch:'main',
    workflows:{[qualifyFile]:{registration_status:'registered',sources:[p]}},roles:{[qualifyFile]:{[p.workflow_blob]:accepted_roles}}};
  assert.equal(registeredPublisherTransition(r,qualifyFile,text,null).passed,true);
  assert.deepEqual(gateFindings(text,null),[]);
  for(const edit of [v=>v.replace('    timeout-minutes: 12\n    steps:', '    timeout-minutes: 12\n    environment: whimwren-release\n    steps:'),
    v=>v.replace("run: 'true'",'run: echo ${{ secrets.WHIMWREN_RELEASE_TOKEN }}')]) {
    const altered=edit(text);assert.throws(()=>compilePublisherSource(qualifyFile,altered,{parseYaml,accepted_roles:qualificationRoles(altered)}));
  }
});

// Task 976a131c PR-2 (PLAN-replay-contract-placement-20261204 §2): the fleet release source has one more job, previous-interfaces,
// which replays the previous sealed generation's node contract on a GitHub-hosted Windows machine with no environment, no Secret and
// a read-only token, and hands its evidence to the release job. The release job stays the only one with production credentials.
const REPLAY_JOB='previous-interfaces';
const REPLAY_CONDITION="inputs.mode == 'preflight' && inputs.fleet_release_run != '' && github.ref == 'refs/heads/main' && github.event_name == 'workflow_dispatch' && github.actor == github.repository_owner && github.triggering_actor == github.repository_owner";
const fleetText=()=>fs.readFileSync(new URL('../../.github/workflows/whimwren-cloud-production-release.yml',import.meta.url),'utf8');
const compileFleet=v=>compilePublisherSource(file,fleetText(),{parseYaml:()=>v,source_kind:'fleet_replay_successor',
  accepted_roles:Object.keys(v.jobs).sort().map(job_id=>({job_id,definition_sha256:roleDefinitionDigest(v.jobs[job_id])}))});

test('publisher compiler: the fleet release registers with its credential-free Windows replay job',()=>{
  const text=fleetText(),v=parseYaml(text);
  // Task 57445713 (方案甲): and the rollback job, which a cancellation does not mark, so GitHub does not force-kill it.
  assert.deepEqual(Object.keys(v.jobs).sort(),[REPLAY_JOB,'release',ROLLBACK_JOB]);
  const compiled=compileFleet(structuredClone(v));
  assert.equal(compiled.source_kind,'fleet_replay_successor');
  assert.deepEqual(Object.keys(compiled.role_digests).sort(),[REPLAY_JOB,'release',ROLLBACK_JOB]);
  // The registered fleet source is this file, byte for byte.
  const r=registry(),fleet=source('fleet_replay_successor');
  assert.equal(fleet.source_yaml,text);
  assert.equal(registeredPublisherSource(r,file,text).passed,true);
  // Only the release job holds the production environment and names Secrets.
  const replay=v.jobs[REPLAY_JOB];
  assert.equal(replay.environment,undefined);
  assert.doesNotMatch(JSON.stringify(replay),/secrets|id-token|github\.token/i);
  assert.equal(v.jobs.release.environment,'whimwren-release');
  assert.equal(v.jobs.release.needs,REPLAY_JOB);
  assert.equal(String(v.jobs.release.if).replace(/\s+/g,' ').trim(),'!cancelled() && '+MIGRATE_ON_MAIN_CONDITION);
  assert.equal(String(replay.if).replace(/\s+/g,' ').trim(),REPLAY_CONDITION);
});

test('publisher compiler: the fleet replay job cannot gain credentials, another runner, more power or a third job',()=>{
  const original=parseYaml(fleetText());
  const replayJob=/unregistered publisher Source: exact fleet replay job/;
  const releaseJob=/unregistered publisher Source: exact fleet release job/;
  const jobs=/unregistered publisher Source: dispatch-only concrete jobs/;
  const step=(v,pred)=>v.jobs[REPLAY_JOB].steps.find(pred);
  const checkout=v=>step(v,s=>String(s.uses??'').startsWith('actions/checkout@'));
  const replayStep=v=>step(v,s=>s.id==='replay');
  for (const [name,mutate,reason] of [
    ['replay job with an environment',v=>v.jobs[REPLAY_JOB].environment='whimwren-release',replayJob],
    ['replay job with an unrelated environment',v=>v.jobs[REPLAY_JOB].environment='other',replayJob],
    ['replay step reads a Secret',v=>replayStep(v).env.LEAK='${{ secrets.WHIMWREN_MIGRATION_DATABASE_URL }}',replayJob],
    ['replay step reads a Secret by index',v=>replayStep(v).env.LEAK="${{ secrets['WHIMWREN_MIGRATION_DATABASE_URL'] }}",replayJob],
    ['replay step reads the job token',v=>replayStep(v).env.GH_TOKEN='${{ github.token }}',replayJob],
    ['replay step reads the whole github context',v=>replayStep(v).env.CTX='${{ toJSON(github) }}',replayJob],
    ['replay step reads every github field',v=>replayStep(v).env.CTX='${{ toJSON(github.*) }}',replayJob],
    ['replay step reads github through an operator',v=>replayStep(v).env.CTX='${{ toJSON(github || 0) }}',replayJob],
    ['replay step joins every github field',v=>replayStep(v).env.CTX="${{ join(github.*, ' ') }}",replayJob],
    ['replay step runs any expression',v=>replayStep(v).run+="\necho ${{ github.repository }}",replayJob],
    ['replay step condition is an expression',v=>replayStep(v).if='${{ toJSON(github.*) }}',replayJob],
    ['replay job asks for an id-token',v=>v.jobs[REPLAY_JOB].permissions['id-token']='write',replayJob],
    ['runs-on a self-hosted node',v=>v.jobs[REPLAY_JOB]['runs-on']=['self-hosted','Windows','X64','whimwren','pool-general','trust-internal'],replayJob],
    ['runs-on ubuntu',v=>v.jobs[REPLAY_JOB]['runs-on']='ubuntu-24.04',replayJob],
    ['runs-on another Windows image',v=>v.jobs[REPLAY_JOB]['runs-on']='windows-latest',replayJob],
    ['runs-on an expression',v=>v.jobs[REPLAY_JOB]['runs-on']="${{ inputs.runner }}",replayJob],
    ['permissions with one more scope',v=>v.jobs[REPLAY_JOB].permissions.actions='read',replayJob],
    ['contents write',v=>v.jobs[REPLAY_JOB].permissions.contents='write',replayJob],
    ['no permissions (workflow-level defaults)',v=>delete v.jobs[REPLAY_JOB].permissions,replayJob],
    ['replay job with needs',v=>v.jobs[REPLAY_JOB].needs='release',replayJob],
    ['replay job with job-level env',v=>v.jobs[REPLAY_JOB].env={NODE_OPTIONS:''},replayJob],
    ['replay job with a strategy',v=>v.jobs[REPLAY_JOB].strategy={matrix:{os:['a','b']}},replayJob],
    ['replay job with a container',v=>v.jobs[REPLAY_JOB].container='node:24',replayJob],
    ['replay job with services',v=>v.jobs[REPLAY_JOB].services={pg:{image:'postgres'}},replayJob],
    ['replay job calls a workflow',v=>v.jobs[REPLAY_JOB].uses='./.github/workflows/other.yml',replayJob],
    ['outputs with one more item',v=>v.jobs[REPLAY_JOB].outputs.extra='${{ steps.replay.outputs.extra }}',replayJob],
    ['outputs from another step',v=>v.jobs[REPLAY_JOB].outputs.evidence='${{ steps.other.outputs.evidence }}',replayJob],
    ['replay job without its condition',v=>delete v.jobs[REPLAY_JOB].if,replayJob],
    ['replay job outside preflight',v=>v.jobs[REPLAY_JOB].if=REPLAY_CONDITION.replace("inputs.mode == 'preflight' && ",''),replayJob],
    ['replay job for any actor',v=>v.jobs[REPLAY_JOB].if=REPLAY_CONDITION.replace(' && github.actor == github.repository_owner',''),replayJob],
    ['replay job on any branch',v=>v.jobs[REPLAY_JOB].if=REPLAY_CONDITION.replace(" && github.ref == 'refs/heads/main'",''),replayJob],
    ['replay job on a push',v=>v.jobs[REPLAY_JOB].if=REPLAY_CONDITION.replace("'workflow_dispatch'","'push'"),replayJob],
    ['checkout keeps its credentials',v=>checkout(v).with['persist-credentials']=true,replayJob],
    ['checkout without persist-credentials',v=>delete checkout(v).with['persist-credentials'],replayJob],
    ['another pinned checkout keeps its credentials',v=>{const c=checkout(v);c.uses='other-owner/checkout@'+'a'.repeat(40);c.with['persist-credentials']=true;},replayJob],
    ['action on a moving tag',v=>checkout(v).uses='actions/checkout@v4',replayJob],
    ['action on a short sha',v=>checkout(v).uses='actions/checkout@11bd719',replayJob],
    ['local action outside .github/actions',v=>step(v,s=>String(s.uses??'').startsWith('./')).uses='./scripts/action',replayJob],
    ['local action escaping .github/actions',v=>step(v,s=>String(s.uses??'').startsWith('./')).uses='./.github/actions/../workflows/x',replayJob],
    ['a fourth job',v=>v.jobs.extra={'runs-on':'ubuntu-24.04',steps:[{run:'true'}]},jobs],
    ['no rollback job',v=>delete v.jobs[ROLLBACK_JOB],jobs],
    ['replay job renamed',v=>{v.jobs.replay=v.jobs[REPLAY_JOB];delete v.jobs[REPLAY_JOB];},jobs],
    ['release without needs',v=>delete v.jobs.release.needs,releaseJob],
    ['release needs as a list',v=>v.jobs.release.needs=[REPLAY_JOB],releaseJob],
    ['release with always()',v=>v.jobs.release.if='always() && '+MIGRATE_ON_MAIN_CONDITION,releaseJob],
    ['release without !cancelled()',v=>v.jobs.release.if=MIGRATE_ON_MAIN_CONDITION,releaseJob],
    ['release with !cancelled() alone',v=>v.jobs.release.if='!cancelled()',releaseJob],
    ['release with !cancelled() after the condition',v=>v.jobs.release.if=MIGRATE_ON_MAIN_CONDITION+' && !cancelled()',releaseJob],
    ['release on ubuntu-latest',v=>v.jobs.release['runs-on']='ubuntu-latest',releaseJob],
  ]) {
    const v=structuredClone(original);mutate(v);
    assert.throws(()=>compileFleet(v),reason,name);
  }
  assert.equal(compileFleet(structuredClone(original)).source_kind,'fleet_replay_successor');
});

// Constraint 5: the release job requires the replay job's success before it records its evidence; a skipped replay is a failure.
test('publisher compiler: the release job requires the replay to have succeeded before it reads its evidence',()=>{
  const original=parseYaml(fleetText());
  const release=v=>v.jobs.release.steps;
  const requireAt=v=>release(v).findIndex(s=>s.env?.REPLAY_RESULT!==undefined);
  const recordAt=v=>release(v).findIndex(s=>s.env?.FLEET_INTERFACE_RESULT!==undefined);
  assert.ok(requireAt(original)>=0&&requireAt(original)<recordAt(original));
  const reason=/unregistered publisher Source: fleet release requires the replay/;
  for (const [name,mutate] of [
    ['no require step',v=>release(v).splice(requireAt(v),1)],
    ['require after record',v=>{const [s]=release(v).splice(requireAt(v),1);release(v).splice(recordAt(v)+1,0,s);}],
    ['require accepts skipped',v=>release(v)[requireAt(v)].run=release(v)[requireAt(v)].run.replace('!= success','= failure')],
    ['require reads another job',v=>release(v)[requireAt(v)].env.REPLAY_RESULT='${{ needs.other.result }}'],
    ['require with continue-on-error',v=>release(v)[requireAt(v)]['continue-on-error']=true],
    ['require only on failure()',v=>release(v)[requireAt(v)].if="${{ failure() }}"],
    ['require echoes then exits 0',v=>release(v)[requireAt(v)].run=release(v)[requireAt(v)].run.replace(/(echo [^\n]*)\n/,'$1; exit 0\n')],
    ['require echo line exits 0 on its own',v=>release(v)[requireAt(v)].run=release(v)[requireAt(v)].run.replace(/( +)exit 1\n/,'$1echo x; exit 0\n$1exit 1\n')],
    ['require with another message',v=>release(v)[requireAt(v)].run=release(v)[requireAt(v)].run.replace(/echo [^\n]*/,'echo replay failed')],
    ['record reads an earlier evidence',v=>release(v)[recordAt(v)].env.FLEET_INTERFACE_RESULT='${{ steps.replay.outputs.evidence }}'],
  ]) {
    const v=structuredClone(original);mutate(v);
    assert.throws(()=>compileFleet(v),reason,name);
  }
});

// Task 57445713 (方案甲): the rollback job runs after the release job whatever its result, a cancellation included, only when the
// release job handed it the rollback. It holds the deploy token in its rollback step alone and has no other power.
const ROLLBACK_JOB='rollback';
const ROLLBACK_CONDITION="always() && needs.release.outputs.rollback == 'needed'";
test('publisher compiler: the rollback job runs only on the hand-over and holds the deploy token in one step',()=>{
  const original=parseYaml(fleetText());
  const exact=/unregistered publisher Source: exact fleet rollback job/;
  const rb=v=>v.jobs[ROLLBACK_JOB];
  const tokenAt=v=>rb(v).steps.findIndex(s=>JSON.stringify(s).includes('secrets.'));
  const checkout=v=>rb(v).steps.find(s=>String(s.uses??'').startsWith('actions/checkout@'));
  assert.equal(String(rb(original).if).replace(/\s+/g,' ').trim(),ROLLBACK_CONDITION);
  assert.equal(rb(original).steps.filter(s=>JSON.stringify(s).includes('secrets.')).length,1);
  for (const [name,mutate] of [
    ['without its condition',v=>delete rb(v).if],
    ['with !cancelled()',v=>rb(v).if="!cancelled() && needs.release.outputs.rollback == 'needed'"],
    ['without always()',v=>rb(v).if="needs.release.outputs.rollback == 'needed'"],
    ['on any hand-over value',v=>rb(v).if="always() && needs.release.outputs.rollback != ''"],
    ['needs another job',v=>rb(v).needs='previous-interfaces'],
    ['needs as a list',v=>rb(v).needs=['release']],
    ['another runner',v=>rb(v)['runs-on']='ubuntu-latest'],
    ['a self-hosted runner',v=>rb(v)['runs-on']=['self-hosted','Linux']],
    ['another environment',v=>rb(v).environment='other'],
    ['no environment',v=>delete rb(v).environment],
    ['contents write',v=>rb(v).permissions.contents='write'],
    ['one more scope',v=>rb(v).permissions['id-token']='write'],
    ['no permissions',v=>delete rb(v).permissions],
    ['an expression timeout',v=>rb(v)['timeout-minutes']='${{ 66 }}'],
    ['its own concurrency',v=>rb(v).concurrency='other'],
    ['job-level env',v=>rb(v).env={X:'1'}],
    ['a strategy',v=>rb(v).strategy={matrix:{a:[1,2]}}],
    ['calls a workflow',v=>rb(v).uses='./.github/workflows/other.yml'],
    ['a second step with the token',v=>rb(v).steps.splice(tokenAt(v),0,{name:'leak',run:'true',env:{T:'${{ secrets.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2 }}'}})],
    ['the token step reads another Secret',v=>rb(v).steps[tokenAt(v)].env.DB='${{ secrets.WHIMWREN_MIGRATION_DATABASE_URL }}'],
    ['another Secret instead of the token',v=>rb(v).steps[tokenAt(v)].env.CLOUDFLARE_API_TOKEN='${{ secrets.WHIMWREN_MIGRATION_DATABASE_URL }}'],
    ['a Secret by index',v=>rb(v).steps[tokenAt(v)].env.CLOUDFLARE_API_TOKEN="${{ secrets['WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2'] }}"],
    ['the job token',v=>rb(v).steps[0].env={GH_TOKEN:'${{ github.token }}'}],
    ['checkout keeps its credentials',v=>checkout(v).with['persist-credentials']=true],
    ['action on a moving tag',v=>checkout(v).uses='actions/checkout@v4'],
    ['the release job hands over from another step',v=>v.jobs.release.outputs.rollback='${{ steps.other.outputs.rollback }}'],
    ['the release job hands over one more output',v=>v.jobs.release.outputs.extra='${{ steps.hand_rollback.outputs.extra }}'],
  ]) {
    const v=structuredClone(original);mutate(v);
    assert.throws(()=>compileFleet(v),exact,name);
  }
  assert.equal(compileFleet(structuredClone(original)).source_kind,'fleet_replay_successor');
});

// Task 6794b63f: the release job reads the Actions API (the newest Worker record and its run) to recover production
// from an earlier release cut off after its first deploy; read only, and nothing beyond the workflow's own reads.
test('publisher compiler: the fleet release job reads Actions and nothing more',()=>{
  const original=parseYaml(fleetText());
  const reads={contents:'read',checks:'read','pull-requests':'read',actions:'read'};
  assert.deepEqual(original.jobs.release.permissions,reads);
  assert.equal(compileFleet(structuredClone(original)).source_kind,'fleet_replay_successor');
  const primary=/unregistered publisher Source: primary job/;
  for (const [name,mutate] of [
    ['actions write',v=>v.jobs.release.permissions.actions='write'],
    ['contents write',v=>v.jobs.release.permissions.contents='write'],
    ['one more scope',v=>v.jobs.release.permissions['id-token']='write'],
    ['one more read',v=>v.jobs.release.permissions.issues='read'],
    ['without actions',v=>delete v.jobs.release.permissions.actions],
    ['read-all',v=>v.jobs.release.permissions='read-all'],
  ]) {
    const v=structuredClone(original);mutate(v);
    assert.throws(()=>compileFleet(v),primary,name);
  }
});

test('B4 rename: the registry schema is read under the new name and the old one; any other is refused',()=>{
  const p=source();
  for(const schema of ['whimwren.production-publisher-sources/1',PUBLISHER_SOURCE_SCHEMA])
    assert.equal(registeredPublisherSource({...registry(),schema},file,p.source_yaml).passed,true,schema);
  assert.equal(registeredPublisherSource({...registry(),schema:'other.production-publisher-sources/1'},file,p.source_yaml).passed,false);
});
