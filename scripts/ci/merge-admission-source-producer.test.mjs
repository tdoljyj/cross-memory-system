import {WORKFLOW_PROFILES_MAX_BYTES} from './whimwren-workflow-profile.mjs';
import {loadPublisherSourceHistoryFixture} from './production-publisher-source-history.fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash,generateKeyPairSync} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {registerHooks} from 'node:module';
import {execFileSync} from 'node:child_process';
import {gzipSync} from 'node:zlib';
import {decodeSourceHistoryFixture,loadSourceHistoryFixture} from './hosted-migration-source-history.fixture.mjs';
import {createNaturalRecorder,formatNaturalPayload,observeEvaluation,admissionEnvelopeInput,operationEnvelopeInput,observeMutation,exportNaturalArtifact,readNaturalArtifact,NATURAL_EVENT_SCHEMA} from './merge-admission-source-producer.mjs';
const here=path.dirname(fileURLToPath(import.meta.url)),stage=path.resolve(here,'../..');
const repo=process.env.WHIMWREN_PRODUCER_TEST_REPO_ROOT??stage;
// Compare the integrated workflow against the real, immutable parent source,
// not a private adjacent checkout or this same already-patched workflow.
const ORIGINAL_WORKFLOW_BASE='b8d021ad974890d77801ed33ae8a8ff3eda80b68';
registerHooks({resolve(specifier,context,next){
  if(specifier.startsWith('./')&&(context.parentURL?.startsWith(pathToFileURL(here).href)||context.parentURL?.includes('/four-sources-formal-implementation/'))){
    const local=path.join(here,specifier),actual=path.join(repo,'scripts/ci',specifier);
    if(!fs.existsSync(local)&&fs.existsSync(actual))return {url:pathToFileURL(actual).href,shortCircuit:true};
  }return next(specifier,context);
}});
const {evaluate,reverify,appCheck,postAppCheck}=await import('./whimwren-work-admission.mjs');
const {appRequest}=await import('./whimwren-managed-auto-merge.mjs');
const {runRecordedHolderOperation}=await import('./whimwren-merge-executor.mjs');

test('original operation snapshots retain the planned Task epoch and exact head authorization',()=>{
  const id='11111111-2222-4333-8444-555555555555';
  for(const kind of ['operation_request','manual_operation_input']){
    const base=formatNaturalPayload(kind,{}),planned=formatNaturalPayload(kind,{task_id:id,execution_epoch:7,head_authorization_id:id});
    assert.equal(Object.hasOwn(base,'task_id'),false,'old events keep their original shape');
    assert.deepEqual([planned.task_id,planned.execution_epoch,planned.head_authorization_id],[id,7,id]);
    const invalid=formatNaturalPayload(kind,{task_id:'free text',execution_epoch:'not-an-epoch',head_authorization_id:'secret'});
    assert.deepEqual([invalid.task_id,invalid.execution_epoch,invalid.head_authorization_id],[null,null,null]);
  }
});
const head='a'.repeat(40),base='b'.repeat(40),at='2026-10-11T06:00:03.000Z';
const env={GITHUB_REPOSITORY:'tdoljyj/cross-memory-system',GITHUB_RUN_ID:'42',GITHUB_RUN_ATTEMPT:'1',GITHUB_JOB:'admission',GITHUB_SHA:base};
const recorder=write=>createNaturalRecorder({env,sourcePath:'scripts/ci/whimwren-work-admission.mjs',now:()=>at,write});

test('typed PR reference preserves a real repo#PR identity without admitting arbitrary secret-bearing text',()=>{
  const projected=formatNaturalPayload('admission_final',{completion:'returned',outcome:{pr_ref:'tdoljyj/cross-memory-system#727'}});
  assert.equal(projected.pr_ref,'tdoljyj/cross-memory-system#727');
  for(const pr_ref of ['owner/repo#0','owner/repo#727 Bearer SECRET','../repo#727','owner/repo#1\nSECRET'])
    assert.equal(formatNaturalPayload('admission_final',{completion:'returned',outcome:{pr_ref}}).pr_ref,null);
});
test('natural allowlist never serializes credentials, raw errors, body, actor or diagnostic reason tails',()=>{
  const events=[],r=recorder(e=>events.push(e));
  r.record('admission_final',{completion:'returned',evaluation_id:'10000000-0000-4000-8000-000000000001',entry:'required',
    outcome:{head_sha:head,pr_ref:'tdoljyj/cross-memory-system#727',admitted:false,verdict:'REJECTED',enforced:true,
      reasons:['claim_trailer_missing: Bearer SECRET','secretishrawreason'],error:'github_pat_SECRET',token:'private',body:'private',actor:'not_canceller'}});
  const raw=JSON.stringify(events);assert.ok(!/SECRET|secretish|github_pat|not_canceller/.test(raw));
  assert.deepEqual(events[0].payload.reason_codes,['CLAIM_TRAILER_MISSING','UNKNOWN_REASON']);
  assert.equal(events[0].source_authenticated,false);assert.equal(events[0].population_completeness,'NOT_ATTESTED');assert.equal(events[0].t0,null);
});
test('source observation time and GITHUB_SHA claim do not become Native lifecycle/current checkout facts',()=>{
  const events=[],r=recorder(e=>events.push(e));r.record('round_ci_observation',{seen:{state:'green',execution:{native_runs:[]}}});
  assert.equal(events[0].event_at,at);assert.match(events[0].time_semantics,/not Native/);
  assert.equal(events[0].source.checkout_sha_claimed,base);assert.match(events[0].source.checkout_semantics,/collector must verify/);
  assert.equal(events[0].payload.termination_cause,'NOT_OBSERVED');
});
test('recording failure is explicit and cannot erase itself from later local records',()=>{
  let fail=true;const events=[],r=recorder(e=>{if(fail)throw Error('SECRET');events.push(e);});
  assert.equal(r.record('batch_initial',{pulls:[]}).status,'NOT_RECORDED');fail=false;r.record('batch_closing',{selected:[],completion:'normal'});
  assert.equal(r.failures,1);assert.equal(events[0].known_recording_failures,1);assert.equal(events[0].sequence,1);
  assert.equal(formatNaturalPayload('cancel_intent',{reason_code:'OWNER_STOP_REQUEST'}).cause,'UNKNOWN_CAUSE');
});
test('observer preserves original returned decision and distinguishes preselection from actual evaluator subject',async()=>{
  const events=[],r=recorder(e=>events.push(e)),value={verdict:'REJECTED',admitted:false,reasons:['claim_trailer_missing']};
  const result=await observeEvaluation(async args=>{args.observation_recorder.record('admission_selected',{evaluation_id:args.evaluation_id,entry:'required',pr:{number:727,head:{sha:head}}});return value;},
    {event:{pull_request:{number:727,head:{sha:base}}}},r);
  assert.equal(result,value);assert.deepEqual(events.map(e=>e.kind),['admission_input','admission_selected','admission_final']);
  assert.equal(events[0].payload.head_sha,base);assert.equal(events[1].payload.head_sha,head);assert.equal(events[2].payload.final_decision_observed,true);
});
test('original evaluator exception remains an exception and only a genuine no-final observation is recorded',async()=>{
  const events=[],r=recorder(e=>events.push(e));await assert.rejects(()=>observeEvaluation(async()=>{throw Error('original');},{},r),/original/);
  assert.equal(events.at(-1).payload.final_decision_observed,false);assert.equal(events.at(-1).payload.evaluation_completion,'exception');
});
test('actual patched evaluator early return runs without network and retains old result',async()=>{
  const events=[],r=recorder(e=>events.push(e));const result=await evaluate({env:{},event:{},eventName:'push',
    observation_recorder:r,fetchImpl:()=>{throw Error('NETWORK_FORBIDDEN');},workspace:repo});
  assert.equal(result.verdict,'NOT_APPLICABLE');assert.equal(result.admitted,true);assert.equal(events.at(-1).kind,'admission_final');
});
test('actual original mutation request exposes only real provider request id, not invented success/cause',async()=>{
  const seen=[];const response=await appRequest(async(url,init)=>{seen.push(init.method);return Response.json({message:'Updating branch',token:'SECRET'},
    {status:202,headers:{'x-github-request-id':'native:42'}});},env,'PUT','/repos/tdoljyj/cross-memory-system/pulls/727/update-branch','mock-only',{expected_head_sha:head});
  assert.deepEqual(seen,['PUT']);assert.equal(response.request_id,'native:42');
  const p=formatNaturalPayload('operation_response',{operation_id:'10000000-0000-4000-8000-000000000001',action:'update_branch',response});
  assert.equal(p.status,202);assert.equal(p.update_confirmation,'NATIVE_POST_OBSERVATION_REQUIRED');assert.equal(p.cancellation_cause,'UNKNOWN_CAUSE');assert.ok(!JSON.stringify(p).includes('SECRET'));
});
test('37a-compatible final input bridge refuses missing Native identity/checkouts and never invents a completed update',()=>{
  assert.equal(admissionEnvelopeInput().status,'PARTIAL');
  const f={schema:NATURAL_EVENT_SCHEMA,kind:'admission_final',payload:{entry:'dispatch_admit'}};
  assert.ok(admissionEnvelopeInput({finalEvent:f}).missing.includes('ENTRY_NOT_IN_PER_PR_GRAMMAR'));
});
test('self-contained installed runner patch emits only pre-job permission and preserves original enforce exits',()=>{
  const file=fs.readFileSync(path.join(stage,'scripts/runner/whimwren-runner-job-started.mjs'),'utf8');
  assert.match(file,/phase:"pre_job_permission",native_job_started_at:null,native_job_completed_at:null/);
  assert.match(file,/return enforce \? 1 : 0/);assert.ok(!file.includes('merge-admission-source-producer.mjs'));
});

const tempFixture=()=>{const directory=fs.mkdtempSync(path.join(os.tmpdir(),'whimwren-natural-source-test-'));
  return {directory,dispose(){const actual=fs.realpathSync(directory);assert.equal(path.dirname(actual),fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(actual).startsWith('whimwren-natural-source-test-'));fs.rmSync(actual,{recursive:true});}};};
test('actual local file streams export a sealed same-attempt packet and refuse cross-attempt or caller authority',()=>{
  const f=tempFixture();try{
    const e={...env,GITHUB_WORKSPACE:f.directory},r=createNaturalRecorder({env:e,sourceUrl:import.meta.url,
      sourcePath:'scripts/ci/whimwren-work-admission.mjs',readCheckout:()=>base,now:()=>at});
    r.record('admission_final',{completion:'returned',outcome:{pr_ref:'tdoljyj/cross-memory-system#727'}});r.finish();
    const result=exportNaturalArtifact({env:e,expected:['admission'],now:()=>at}),raw=fs.readFileSync(result.filename,'utf8'),p=JSON.parse(raw);
    assert.equal(result.local_stream.status,'CLOSED_LOCAL_STREAM');assert.equal(p.sessions[0].executed_checkout_sha,base);
    assert.equal(p.provider_population.status,'NOT_ATTESTED');assert.equal(p.events[0].payload.pr_ref,'tdoljyj/cross-memory-system#727');
    assert.equal(readNaturalArtifact(raw,p.identity).status,'NATURAL_ARTIFACT_DATA_CANDIDATE');
    assert.equal(readNaturalArtifact(raw,{...p.identity,attempt:2}).status,'PARTIAL');
    p.source_authenticated=true;p.official_metric=true;assert.equal(readNaturalArtifact(JSON.stringify(p),p.identity).official_metric,false);
  }finally{f.dispose();}
});
test('B4 rename: an exported packet is read under the new artifact, event and session schema names and the old ones',()=>{
  const f=tempFixture();try{
    const e={...env,GITHUB_WORKSPACE:f.directory},r=createNaturalRecorder({env:e,sourceUrl:import.meta.url,
      sourcePath:'scripts/ci/whimwren-work-admission.mjs',readCheckout:()=>base,now:()=>at});
    r.record('admission_final',{completion:'returned',outcome:{pr_ref:'tdoljyj/cross-memory-system#727'}});r.finish();
    const result=exportNaturalArtifact({env:e,expected:['admission'],now:()=>at}),p=JSON.parse(fs.readFileSync(result.filename,'utf8'));
    const renamed=structuredClone(p);renamed.schema=renamed.schema.replace(/^whimwren\./,'whimwren.');
    for(const x of [...renamed.events,...renamed.sessions])x.schema=x.schema.replace(/^whimwren\./,'whimwren.');
    assert.equal(renamed.schema,'whimwren.merge-admission-natural-artifact/1');
    assert.equal(renamed.events[0].schema,'whimwren.merge-admission-natural-source-event/1');
    for(const packet of [p,renamed])assert.equal(readNaturalArtifact(JSON.stringify(packet),p.identity).status,'NATURAL_ARTIFACT_DATA_CANDIDATE');
    assert.equal(readNaturalArtifact(JSON.stringify({...p,schema:'other.merge-admission-natural-artifact/1'}),p.identity).status,'PARTIAL');
  }finally{f.dispose();}
});
test('open, missing-producer, unknown-selection and corrupt streams retain explicit gaps rather than empty zeros',()=>{
  const f=tempFixture();try{
    const e={...env,GITHUB_WORKSPACE:f.directory},r=createNaturalRecorder({env:e,sourceUrl:import.meta.url,sourcePath:'scripts/ci/whimwren-work-admission.mjs',readCheckout:()=>base});
    r.record('batch_candidate',{selection_state:'unknown',reason_code:'SELECTION_READ_FAILED'});
    const first=exportNaturalArtifact({env:e,expected:['admission','slot']});assert.ok(first.local_stream.known_gaps.includes('PRODUCER_SESSION_NOT_CLOSED'));
    assert.ok(first.local_stream.known_gaps.includes('EXPECTED_PRODUCER_MISSING:slot'));assert.ok(first.local_stream.known_gaps.includes('BATCH_SELECTION_UNKNOWN'));
    const dir=path.join(f.directory,'.whimwren-r9-source-events','42-1-admission'),stream=fs.readdirSync(dir).find(n=>n.endsWith('.jsonl'));
    fs.appendFileSync(path.join(dir,stream),'TRUNCATED');const broken=exportNaturalArtifact({env:e,expected:['admission']});
    assert.equal(broken.status,'ARTIFACT_GAP_WITNESS');const p=JSON.parse(fs.readFileSync(broken.filename));assert.equal(p.events,null);assert.equal(p.population_count,null);
  }finally{f.dispose();}
});
test('original mutation exceptions keep the exception and produce an explicit no-response witness',async()=>{
  const events=[],r=recorder(e=>events.push(e));await assert.rejects(()=>observeMutation(async()=>{throw Error('SECRET');},r,
    {operation_id:'10000000-0000-4000-8000-000000000001',action:'update_branch'}),/SECRET/);
  assert.equal(events[0].kind,'operation_failure');assert.equal(events[0].payload.response_observed,false);assert.ok(!JSON.stringify(events).includes('SECRET'));
});
test('actual App posting failures are preserved as failures and projected without raw errors',async()=>{
  const events=[],r=recorder(e=>events.push(e)),key=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'});
  const result=await appCheck({env:{...env,ADMISSION_HEAD_SHA:head,ADMISSION_PR_NUMBER:'727',ADMISSION_OUTCOME:'failure',
    WHIMWREN_ADMISSION_APP_ID:'5164952',WHIMWREN_ADMISSION_APP_PRIVATE_KEY:key},observation_recorder:r,
    fetchImpl:async()=>{throw Error('SECRET provider exception');}});
  // 块 C 起准入不再发 whimwren-merge-slot，只剩 whimwren-admission-verified 这一条。
  assert.equal(result.posted,false);assert.equal(events.filter(e=>e.kind==='app_check').length,1);
  assert.ok(events.every(e=>e.payload.posting_state==='post_failed'));assert.ok(!JSON.stringify(events).includes('SECRET'));
});
test('actual publication begin/finish evidence survives the recorder and binds Native suffix; revoked or mismatched epochs never qualify',async()=>{
  const uid=n=>'10000000-0000-4000-8000-'+String(n).padStart(12,'0'),pub=uid(20),claim=uid(21),begin=uid(22),finish=uid(23);
  const key=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'});
  for(const revoked of [false,true]){
    const events=[],r=recorder(e=>events.push(e));let posted=null,patches=0;
    const fetchImpl=async(url,init={})=>{let body;
      if(url.includes('/rpc/whimwren_work_verify_v1')){const input=JSON.parse(init.body).p_input;
        body=input.action==='resolve_pr_claim'?{status:'ok',binding_status:'bound',reason:null,repository:env.GITHUB_REPOSITORY,pr_number:727,
          pr_ref:`${env.GITHUB_REPOSITORY}#727`,head_sha:head,base_sha:base,target_branch:'main',scope:'project:0597aa60-9b98-4da6-a4ab-63d7705b632f',task_id:uid(24),
          claim:{claim_id:claim,task_id:uid(24),context_key:'project:0597aa60-9b98-4da6-a4ab-63d7705b632f',fence:3,execution_epoch:3,lease_version:1,
            status:'ACTIVE',execution_handover_pending:false,expires_at:'2099-01-01T00:00:00.000Z'},head_authorization_id:uid(25),auto_bound:false,receipt_id:null}:
          input.action==='publication_begin'?{verdict:'ADMITTED',publication_id:pub,receipt_id:begin,execution_epoch:3}:
          {status:'committed',receipt_id:finish,execution_epoch:3,must_revoke:revoked};}
      else if(url.endsWith('/pulls/727'))body={number:727,state:'open',draft:false,head:{sha:head,repo:{full_name:env.GITHUB_REPOSITORY}},
        base:{sha:base,ref:'main',repo:{full_name:env.GITHUB_REPOSITORY,default_branch:'main'}},changed_files:1,body:`Whimwren-Work-Claim: ${claim}`};
      else if(url.includes('/pulls/727/files?'))body=[{filename:'docs/test.md',status:'modified'}];
      else if(url.endsWith('/installation'))body={id:99};
      else if(url.endsWith('/access_tokens'))body={token:'mock-app-only'};
      else if(url.endsWith('/check-runs')&&init.method==='POST'){posted=JSON.parse(init.body);body={id:555};}
      else if(url.endsWith('/check-runs/555')&&init.method==='PATCH'){patches++;body={id:555};}
      else throw Error('Unexpected mocked original publication request');
      return Response.json(body);
    };
    const result=await postAppCheck({env:{...env,GITHUB_TOKEN:'mock-gh-only',WHIMWREN_CONTEXT_READ_TOKEN:'mock-binding-only',
      WHIMWREN_SUPABASE_URL:'https://supabase.test',WHIMWREN_SUPABASE_PUBLISHABLE_KEY:'mock-public',WHIMWREN_ADMISSION_APP_ID:'5164952',
      WHIMWREN_ADMISSION_APP_PRIVATE_KEY:key,ADMISSION_OUTCOME:'success'},headSha:head,prNumber:727,success:true,title:'test',summary:'test',
      observation_recorder:r,fetchImpl});
    assert.equal(result.posted,true);assert.equal(patches,revoked?1:0);assert.equal(result.conclusion,revoked?'failure':'success');
    assert.equal(posted.external_id,`pr:727:run:42:publication:${pub}`);
    const observed=events[0];assert.equal(observed.payload.publication_observation.finish_receipt_id,finish);
    assert.ok(!JSON.stringify(events).includes('mock-binding-only'));assert.ok(!JSON.stringify(events).includes('mock-app-only'));
    const native={repository:env.GITHUB_REPOSITORY,pr_number:727,head_sha:head,run_id:'42',run_attempt:1,
      native_pr:{number:727,head_sha:head,base_repository:env.GITHUB_REPOSITORY,base_ref:'main',default_branch:'main',state:'open',draft:false},
      native_run:{id:'42',run_attempt:1,event:'pull_request_target',path:'.github/workflows/whimwren-work-admission.yml',head_sha:base,head_branch:'main',pull_requests:[727],status:'completed',conclusion:'success',run_started_at:at},
      native_job:{id:'101',run_id:'42',run_attempt:1,name:'whimwren-work-admission',status:'completed',conclusion:'success'}};
    const f={...observed,kind:'admission_final',source:{...observed.source,executed_checkout_sha:subject},payload:{entry:'required',final_decision_observed:true,head_sha:head,pr_ref:env.GITHUB_REPOSITORY+'#727',claim_id:null,verdict:'ADMITTED',admitted:true,reason_codes:[]}};
    const app={id:555,app:{id:5164952},name:'whimwren-admission-verified',head_sha:head,status:'completed',conclusion:result.conclusion,external_id:posted.external_id};
    const args={finalEvent:f,appEvent:observed,nativeIdentity:native,appNativeObservation:app,sourceCheckoutSha:subject};
    const mapped=admissionEnvelopeInput(args);assert.equal(mapped.status,revoked?'PARTIAL':'ENVELOPE_INPUT_CANDIDATE');
    if(!revoked){assert.equal(mapped.packet.app_observation.external_id,posted.external_id);
      const mismatched=structuredClone(observed);mismatched.payload.publication_observation.finish_execution_epoch=4;
      assert.equal(admissionEnvelopeInput({...args,appEvent:mismatched}).status,'PARTIAL');
      assert.equal(admissionEnvelopeInput({...args,appNativeObservation:{...app,external_id:`pr:728:run:42:publication:${pub}`}}).status,'PARTIAL');
      const absent=structuredClone(observed);absent.payload.publication_observation=null;
      assert.equal(admissionEnvelopeInput({...args,appEvent:absent}).status,'PARTIAL');}
  }
});
test('a known no-prior-green candidate records exclusion and a closed original reverify loop, without network use outside mocks',async()=>{
  const events=[],r=recorder(e=>events.push(e)),pr={number:727,draft:false,head:{sha:head},base:{sha:base,ref:'main',repo:{default_branch:'main',full_name:env.GITHUB_REPOSITORY}}};
  const result=await reverify({env:{...env,GITHUB_TOKEN:'mock-only',WHIMWREN_ADMISSION_APP_ID:'5164952',WHIMWREN_ADMISSION_APP_PRIVATE_KEY:'mock-only'},
    workspace:repo,observation_recorder:r,fetchImpl:async url=>Response.json(url.includes('/pulls?')?[pr]:{total_count:0,check_runs:[]})});
  assert.equal(result.errors.length,0);assert.deepEqual(events.map(e=>e.kind),['batch_initial','batch_candidate','batch_closing']);
  assert.equal(events[1].payload.reason_code,'NO_PRIOR_GREEN');assert.equal(events[0].payload.candidate_count,1);
});

const sha256=x=>createHash('sha256').update(x).digest('hex');
const gitBlob=x=>createHash('sha1').update('blob '+Buffer.byteLength(x)+'\0').update(x).digest('hex');
const subject='891ea2e7a68e0a3201b64a8fd173f4d50a4c18dc';
const holderEnv={...env,WHIMWREN_CONTEXT_READ_TOKEN:'fixture-native-read'};
const holderFetch=(fetchImpl,pr)=>async(url,init={})=>{
  if(String(url).includes('/rest/v1/rpc/whimwren_work_verify_v1')){
    const input=JSON.parse(init.body).p_input,id='10000000-0000-4000-8000-000000000001',scope='project:0597aa60-9b98-4da6-a4ab-63d7705b632f';
    assert.equal(input.action,'resolve_pr_claim');assert.equal(input.read_only,true);
    return Response.json({status:'ok',binding_status:'bound',reason:null,repository:env.GITHUB_REPOSITORY,pr_number:pr.number,
      pr_ref:`${env.GITHUB_REPOSITORY}#${pr.number}`,head_sha:pr.head.sha,base_sha:pr.base.sha,target_branch:'main',scope,task_id:id,
      claim:{claim_id:id,task_id:id,context_key:scope,fence:12,execution_epoch:1,lease_version:1,expires_at:'2099-01-01T00:00:00.000Z',status:'ACTIVE',execution_handover_pending:false},
      head_authorization_id:'10000000-0000-4000-8000-000000000002',auto_bound:false,receipt_id:null});
  }
  return fetchImpl(url,init);
};
test('recorded holder entry refuses non-opt-in and changed live authority without issuing an operation',async()=>{
  let calls=0;const fetchImpl=()=>{calls++;throw Error('NETWORK_FORBIDDEN');};
  assert.equal((await runRecordedHolderOperation({env:{},input:{},fetchImpl})).status,'REFUSED');assert.equal(calls,0);
  const pr={number:727,state:'open',draft:false,auto_merge:null,head:{sha:head},base:{ref:'main',sha:base,repo:{full_name:env.GITHUB_REPOSITORY,default_branch:'main'}},
    body:'Whimwren-Work-Claim: 10000000-0000-4000-8000-000000000001\nWhimwren-Work-Scope: project:0597aa60-9b98-4da6-a4ab-63d7705b632f'};
  const outcome=await runRecordedHolderOperation({env:{...holderEnv,GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_ACTOR:'owner',GITHUB_REPOSITORY_OWNER:'owner'},
    input:{measurement_opt_in:'true',measurement_operation:'update_branch',measurement_pr:'727',measurement_head:head},
    fetchImpl:holderFetch(async url=>{assert.ok(!url.includes('update-branch'));return Response.json(url.includes('/pulls/')?pr:{commit:{sha:base}});},pr),authorizeOperation:async()=>({valid:false})});
  assert.equal(outcome.status,'REFUSED');
});
test('holder actual source entry records its own pre/request/real response/fresh post and never authenticates caller JSON',async()=>{
  const events=[],r=recorder(e=>events.push(e)),next='c'.repeat(40);let changed=false;const methods=[];
  const pr={number:727,state:'open',draft:false,auto_merge:null,head:{sha:head},base:{ref:'main',sha:base,repo:{full_name:env.GITHUB_REPOSITORY,default_branch:'main'}},
    body:'Whimwren-Work-Claim: 10000000-0000-4000-8000-000000000001\nWhimwren-Work-Scope: project:0597aa60-9b98-4da6-a4ab-63d7705b632f'};
  const fetchImpl=async(url,init={})=>{methods.push(init.method??'GET');
    if(url.endsWith('/update-branch')){changed=true;return Response.json({message:'accepted',head:'untrusted extra',token:'SECRET'},{status:202,headers:{'x-github-request-id':'provider:actual'}});}
    if(url.includes('/commits/'))return Response.json({sha:next,parents:[{sha:head},{sha:base}]});
    return Response.json(url.includes('/pulls/')?{...pr,head:{sha:changed?next:head}}:{commit:{sha:base}});
  };
  const actual=await runRecordedHolderOperation({env:{...holderEnv,GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_ACTOR:'owner',GITHUB_REPOSITORY_OWNER:'owner'},workspace:repo,
    input:{measurement_opt_in:'true',measurement_operation:'update_branch',measurement_pr:'727',measurement_head:head,source_authenticated:true,receipt_id:'HANDWRITTEN'},
    observation_recorder:r,fetchImpl:holderFetch(fetchImpl,pr),authorizeOperation:async()=>({valid:true,pr,mode:{state:'normal'},observation_fence:12}),getToken:async()=>({token:'mock-only'})});
  assert.equal(actual.status,'RECORDED_ORIGINAL_OPERATION');assert.equal(methods.filter(m=>m==='PUT').length,1);
  assert.deepEqual(events.map(e=>e.kind),['manual_operation_input','operation_pre','operation_request','operation_response','operation_post']);
  assert.equal(events.at(-1).payload.head_sha,next);assert.equal(events[3].payload.status,202);assert.equal(events[3].payload.provider_request_id,'provider:actual');
  assert.ok(!JSON.stringify(events).includes('SECRET'));assert.ok(!JSON.stringify(events).includes('HANDWRITTEN'));
});
test('holder 202 with unchanged actual fresh post stays unconfirmed, rather than inventing a success',async()=>{
  const events=[],r=recorder(e=>events.push(e)),pr={number:727,state:'open',draft:false,auto_merge:null,head:{sha:head},base:{ref:'main',sha:base,repo:{full_name:env.GITHUB_REPOSITORY,default_branch:'main'}},
    body:'Whimwren-Work-Claim: 10000000-0000-4000-8000-000000000001\nWhimwren-Work-Scope: project:0597aa60-9b98-4da6-a4ab-63d7705b632f'};
  const result=await runRecordedHolderOperation({env:{...holderEnv,GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_ACTOR:'owner',GITHUB_REPOSITORY_OWNER:'owner'},workspace:repo,
    input:{measurement_opt_in:'true',measurement_operation:'update_branch',measurement_pr:'727',measurement_head:head},observation_recorder:r,
    fetchImpl:holderFetch(async url=>Response.json(url.endsWith('/update-branch')?{message:'accepted'}:url.includes('/commits/')?{sha:head,parents:[{sha:base}]}:url.includes('/pulls/')?pr:{commit:{sha:base}},url.endsWith('/update-branch')?{status:202}:{}),pr),
    authorizeOperation:async()=>({valid:true,pr,mode:{state:'normal'},observation_fence:12}),getToken:async()=>({token:'mock-only'})});
  assert.equal(result.confirmation,'NOT_YET_CHANGED');assert.equal(events.at(-1).payload.head_sha,head);
});
const targetScope={project_id:'0597aa60-9b98-4da6-a4ab-63d7705b632f',queue_ref:'merge:tdoljyj/cross-memory-system:main'};
function sourceFixture(){const paths={script:'scripts/ci/whimwren-work-admission.mjs',workflow:'.github/workflows/whimwren-work-admission.yml',
  reverify_workflow:'.github/workflows/whimwren-work-admission-reverify.yml',policy:'config/merge-admission-policy.json'};
  const bytes=Object.fromEntries(Object.entries(paths).map(([k,v])=>[k,fs.readFileSync(path.join(repo,v),'utf8')]));
  const s={grammar:'whimwren.work-admission.evaluate-observation/1',...Object.fromEntries(Object.entries(paths).flatMap(([k,v])=>[[k+'_path',v],[k+'_blob',gitBlob(bytes[k])]])),app_id:5164952};
  const execution={profiles_sha256:sha256(fs.readFileSync(path.join(repo,'scripts/ci/whimwren-gated-proof-profiles.json'))),
    role_specs_sha256:sha256(fs.readFileSync(path.join(repo,'scripts/ci/whimwren-gated-proof-role-specs.json')))};
  return {paths,bytes,s,execution};}
test('real request/response mapping leaves 202 pending and requires an independently observed Native post',()=>{
  const events=[],r=recorder(e=>events.push(e)),operation_id='10000000-0000-4000-8000-000000000001',pr={number:727,head:{sha:head},base:{sha:base,ref:'main'}};
  r.record('operation_pre',{operation_id,pr,main_sha:base});r.record('operation_request',{operation_id,pre_observation_id:events[0].record_id,pr,main_sha:base,
    expected_head_sha:head,action:'update_branch'});r.record('operation_response',{operation_id,action:'update_branch',response:{status:202,request_id:'actual:mock'}});
  const result=operationEnvelopeInput({preEvent:events[0],requestEvent:events[1],responseEvent:events[2],scope:targetScope,sourceRef:'a'.repeat(64),collectedAt:at});
  assert.equal(result.status,'OPERATION_INPUT_CANDIDATE');assert.equal(result.after_raw,null);assert.equal(JSON.parse(result.response_raw).status,202);
  const bad=structuredClone(events[2]);bad.attempt=2;assert.equal(operationEnvelopeInput({preEvent:events[0],requestEvent:events[1],responseEvent:bad,
    scope:targetScope,sourceRef:'a'.repeat(64),collectedAt:at}).status,'PARTIAL');
});
test('an inactive recorder does not query checkout identity or perform a hidden Git read',()=>{
  let queried=0;const r=createNaturalRecorder({env:{},workspace:repo,sourceUrl:import.meta.url,readCheckout:()=>{queried++;throw Error('FORBIDDEN');}});
  assert.equal(r.record('batch_initial',{pulls:[]}).status,'NOT_RECORDED');assert.equal(queried,0);
});
