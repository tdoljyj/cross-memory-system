// Dispatch publication sources have their own bounded catalogue. They are not
// pull-request test proofs, VM qualification, production grants or credentials.
import {createHash} from 'node:crypto';
import {roleDefinitionDigest,workflowBlob} from './whimwren-workflow-profile.mjs';
export const COMPONENT_VERSION = "1.0.0";
export const PUBLISHER_SOURCE_PATH='scripts/ci/whimwren-production-publisher-sources.json';
export const PUBLISHER_SOURCE_SCHEMA='clued.production-publisher-sources/1';
// B4 改名：读方先认 whimwren. 新名、clued. 旧名兜底；登记表本身仍写旧名，换写新名另一个 PR。
export const PUBLISHER_SOURCE_SCHEMAS=Object.freeze(['whimwren.production-publisher-sources/1',PUBLISHER_SOURCE_SCHEMA]);
export const PUBLISHER_SOURCE_PIN_FIX='node scripts/ci/whimwren-publisher-source-pins.mjs --root <checkout> --write';
// Task 976a131c PR-2 (PLAN-replay-contract-placement-20261204 §2): the fleet release source also has this job. It replays the
// previous sealed generation's node contract on a GitHub-hosted Windows machine, with no environment, no Secret and a read-only
// token, and hands its evidence to the release job; the release job stays the one job with production credentials.
export const PUBLISHER_REPLAY_JOB='previous-interfaces';
// Task 57445713 (方案甲, PLAN-57445713-cancel-grace-20261211): and the rollback job. The release job only hands the rollback
// over; this job, whose condition is true after a cancellation, so GitHub does not mark it cancelled nor force-kill it after
// five minutes, rolls back with the deploy token in its rollback step alone.
export const PUBLISHER_ROLLBACK_JOB='rollback';
export const PUBLISHER_FILES=Object.freeze({
  '.github/workflows/whimwren-cloud-production-release.yml':{purpose:'production_publisher',primary_ids:['release'],replay_id:PUBLISHER_REPLAY_JOB,rollback_id:PUBLISHER_ROLLBACK_JOB},
  '.github/workflows/clued-production-publisher-qualification.yml':{purpose:'production_publisher_qualification',primary_ids:['host-principal-probe','qualify']},
});
export const PUBLISHER_RUN_LABEL="${{ format('clued-publisher-{0}-{1}', github.run_id, github.run_attempt) }}";
export const PUBLISHER_LABELS=Object.freeze(['self-hosted','Linux','X64','clued-production-publisher-v1',PUBLISHER_RUN_LABEL]);
export const PUBLISHER_OWNER_CONDITION="github.ref == 'refs/heads/main' && github.actor == github.repository_owner && github.triggering_actor == github.repository_owner";
export const PUBLISHER_JOB_CONDITION=`needs.admission-gate.outputs.admitted == 'true' && (${PUBLISHER_OWNER_CONDITION})`;
export const PUBLISHER_PROBE_LABELS=Object.freeze(['self-hosted','Windows','X64','clued','pool-general','trust-internal','cap-python312','cap-node24','site-company']);
export const PUBLISHER_PROBE_CONDITION=`needs.admission-gate.outputs.admitted == 'true' && (${PUBLISHER_OWNER_CONDITION} && inputs.mode == 'host-principal-probe')`;
export const PUBLISHER_QUALIFY_CONDITION=`needs.admission-gate.outputs.admitted == 'true' && (${PUBLISHER_OWNER_CONDITION} && (inputs.mode == 'success' || inputs.mode == 'failure' || inputs.mode == 'cancel'))`;
const FLEET_REPLAY_KIND='fleet_replay_successor';
// Task 7ed7aa16 (PLAN-migrate-on-merge-20261201 §1.3): the fleet release is also called by whimwren-migrate-on-main.yml.
// The Owner rule belongs to a dispatch; a push call is admitted for migrate, and (task 57445713, PLAN-57445713-3c-open
// §B3) for deploy or release on the caller run's first attempt only (addendum §1.1: push is the caller's one trigger).
// The call passes exactly these inputs and, by name, every migrate credential; the deploy token is optional, passed by
// the release call alone. Push is never this workflow's own trigger.
export const PUBLISHER_MIGRATE_ON_MAIN_CONDITION="github.ref == 'refs/heads/main' && ((github.event_name == 'workflow_dispatch' && github.actor == github.repository_owner && github.triggering_actor == github.repository_owner) || (github.event_name == 'push' && (inputs.mode == 'migrate' || ((inputs.mode == 'deploy' || inputs.mode == 'release') && github.run_attempt == '1'))))";
const FLEET_CALL=Object.freeze({inputs:{mode:{type:'string',required:true},migrations:{type:'string',default:''},
  fleet_release_run:{type:'string',default:''}},secrets:{WHIMWREN_PRODUCTION_BACKUP_KEY:{required:true},
  WHIMWREN_ATTESTATION_DATABASE_URL_V2:{required:true},WHIMWREN_MIGRATION_DATABASE_URL:{required:true},
  WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2:{required:false}}});
// Whimwren rename B8: the release call may also pass the optional staged gateway token (the rotation step); a registered
// Source pinned before it keeps FLEET_CALL exactly.
const FLEET_CALL_B8=Object.freeze({...FLEET_CALL,secrets:{...FLEET_CALL.secrets,WHIMWREN_DB_GATEWAY_TOKEN_NEXT:{required:false}}});
// The release job of the fleet source runs after the replay job whatever its result, never after a cancellation: its require
// step decides (constraint 5). Exactly this text; always() or another spelling is not accepted.
export const PUBLISHER_FLEET_RELEASE_CONDITION=`!cancelled() && ${PUBLISHER_MIGRATE_ON_MAIN_CONDITION}`;
export const PUBLISHER_REPLAY_CONDITION="inputs.mode == 'preflight' && inputs.fleet_release_run != '' && github.ref == 'refs/heads/main' && github.event_name == 'workflow_dispatch' && github.actor == github.repository_owner && github.triggering_actor == github.repository_owner";
export const PUBLISHER_ROLLBACK_CONDITION="always() && needs.release.outputs.rollback == 'needed'";
const ROLLBACK_KEYS=Object.freeze(['needs','if','runs-on','timeout-minutes','environment','permissions','defaults','steps']);
const ROLLBACK_OUTPUTS=Object.freeze({rollback:'${{ steps.hand_rollback.outputs.rollback }}',record:'${{ steps.hand_rollback.outputs.record }}'});
// Whimwren rename B4-2: the production release environment. The current source (fleet_replay_successor) must name it
// whimwren-release — strictly, as fleetRollbackJob requires below. Only the two historical pinned sources
// (legacy_predecessor, gated_successor) still carry the old name clued-release byte for byte, so those two accept either.
const RELEASE_ENVIRONMENT=Object.freeze(['clued-release','whimwren-release']);
const ROLLBACK_TOKEN='${{ secrets.WHIMWREN_CLOUDFLARE_DEPLOY_TOKEN_V2 }}';
const ROLLBACK_CREDENTIAL=/\bsecrets\b|id-token|github\.token/i;
const REPLAY_KEYS=Object.freeze(['if','runs-on','timeout-minutes','permissions','outputs','steps']);
const REPLAY_RUNNER='windows-2025';
const REPLAY_OUTPUTS=Object.freeze({evidence:'${{ steps.replay.outputs.evidence }}'});
const REPLAY_RESULT='${{ needs.'+PUBLISHER_REPLAY_JOB+'.result }}',REPLAY_EVIDENCE='${{ needs.'+PUBLISHER_REPLAY_JOB+'.outputs.evidence }}';
const PREFLIGHT_STEP_CONDITION="inputs.mode == 'preflight' && inputs.fleet_release_run != ''";
// The replay job's steps carry no expression at all (its if and outputs are compared verbatim): an allow-list, so no Secret,
// token or github context can reach a step in any spelling. The job keys name no Secret or id-token either.
const REPLAY_CREDENTIAL=/\bsecrets\b|id-token/i;
// Constraint 5: the Require step's whole script, verbatim.
const REQUIRE_REPLAY_SCRIPT=['if [ "$REPLAY_RESULT" != success ]; then',
  '  echo "::error title=上一包接口检查::the '+PUBLISHER_REPLAY_JOB+' job ended $REPLAY_RESULT; its log says why" >&2',
  '  exit 1','fi'].join('\n');
const PINNED_ACTION=/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/,LOCAL_ACTION=/^\.\/\.github\/actions\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;
const FLEET_RELEASE_TIMEOUT="${{ (inputs.mode == 'deploy' || inputs.mode == 'release') && 207 || inputs.mode == 'fleet-accept' && 10 || 45 }}";
const hash=text=>createHash('sha256').update(text).digest('hex');
const sha=/^[a-f0-9]{40}$/,digest=/^[a-f0-9]{64}$/;
const plain=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const canonical=x=>Array.isArray(x)?x.map(canonical):plain(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])):x;
// Task 6794b63f: the fleet release job reads the Actions API (the newest Worker record, its run's jobs) to recover first.
const FLEET_RELEASE_PERMISSIONS={contents:'read',checks:'read','pull-requests':'read',actions:'read'};
const same=(a,b)=>JSON.stringify(canonical(a))===JSON.stringify(canonical(b));
const keys=(x,list)=>plain(x)&&same(Object.keys(x).sort(),[...list].sort());
const condition=x=>String(x??'').replace(/^\$\{\{\s*|\s*\}\}$/g,'').replace(/\s+/g,' ').trim();
const bad=reason=>{throw Error('unregistered publisher Source: '+reason);};
const unknown=reason=>({passed:false,state:'unknown',reason});

// Registration only: parseYaml is the locked YAML parser. accepted_roles are
// separately reviewed full job-definition digests, never inferred by runtime.
export function compilePublisherSource(file,text,{parseYaml,accepted_roles,source_kind='gated_successor',operation}={}) {
  const descriptor=Object.hasOwn(PUBLISHER_FILES,file)?PUBLISHER_FILES[file]:null;
  if(!descriptor||typeof text!=='string'||!text.length||Buffer.byteLength(text)>131072||
    Buffer.from(text,'utf8').toString('utf8')!==text||typeof parseYaml!=='function'||
    /\r(?!\n)|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u2028\u2029]/.test(text))bad('file/source/parser');
  const legacy=source_kind==='legacy_predecessor',fleet=source_kind===FLEET_REPLAY_KIND;
  const primary_ids=descriptor.primary_ids;
  operation??=legacy?'predecessor':descriptor.purpose==='production_publisher'?'modify_workflow':'install_workflow';
  if(legacy?operation!=='predecessor':!['modify_workflow','install_workflow'].includes(operation)||
    descriptor.purpose==='production_publisher'&&operation!=='modify_workflow')bad('exact Source operation');
  if((legacy||fleet)?descriptor.purpose!=='production_publisher':source_kind!=='gated_successor')bad('source kind');
  const value=parseYaml(text),production=descriptor.purpose==='production_publisher';
  if(!plain(value)||!(fleet?keys(value.on,['workflow_dispatch','workflow_call'])&&(same(value.on.workflow_call,FLEET_CALL)||same(value.on.workflow_call,FLEET_CALL_B8)):
    keys(value.on,['workflow_dispatch']))||!plain(value.jobs)||
    !same(Object.keys(value.jobs).sort(),[...primary_ids,...legacy?[]:fleet?[descriptor.replay_id,descriptor.rollback_id]:['admission-gate']].sort()))bad('dispatch-only concrete jobs');
  const inputs=value.on.workflow_dispatch?.inputs;
  if(!legacy&&!fleet&&(!plain(inputs)||inputs.admission_run_id?.type!=='string'||inputs.admission_run_id?.required!==true))bad('exact dispatch admission input');
  if(!production&&(!same(inputs.mode?.options,['host-principal-probe','success','failure','cancel'])||
    inputs.mode?.type!=='choice'||inputs.mode?.required!==true))bad('qualification modes');
  const job_ids=Object.keys(value.jobs).sort();
  if(!Array.isArray(accepted_roles)||accepted_roles.length!==job_ids.length||
    new Set(accepted_roles.map(r=>r?.job_id)).size!==job_ids.length||
    accepted_roles.some(r=>!keys(r,['job_id','definition_sha256'])||!job_ids.includes(r.job_id)||
      !digest.test(r.definition_sha256)||r.definition_sha256!==roleDefinitionDigest(value.jobs[r.job_id])))bad('independent primary roles');
  if(!same(value.permissions,fleet?{contents:'read',checks:'read','pull-requests':'read'}:{contents:'read'}))bad('workflow permissions');
  if(!production&&(Object.values(value.jobs).some(j=>j.environment!==undefined)||/\bsecrets\s*(?:\.|\[)/i.test(text)))
    bad('qualification must have no environment or Secrets');
  const commands={};
  for(const id of primary_ids) {
    const job=value.jobs[id],probe=id==='host-principal-probe';
    if(!plain(job)||job.uses!==undefined||job.strategy!==undefined||!Array.isArray(job.steps)||!job.steps.length||
      job.permissions!==undefined&&!(fleet&&same(job.permissions,FLEET_RELEASE_PERMISSIONS))&&
      (!keys(job.permissions,['contents'])||job.permissions.contents!=='read'))bad('primary job');
    if(fleet) {
      if(job['runs-on']!=='ubuntu-24.04'||job['timeout-minutes']!==FLEET_RELEASE_TIMEOUT||
        job.needs!==descriptor.replay_id||condition(job.if)!==PUBLISHER_FLEET_RELEASE_CONDITION)bad('exact fleet release job');
      fleetRequiresReplay(job);
    } else if(!Number.isInteger(job['timeout-minutes'])||job['timeout-minutes']<1||
      job['timeout-minutes']>(production?45:probe?5:12))bad('primary job timeout');
    if(!legacy&&!fleet&&(!same(job['runs-on'],probe?PUBLISHER_PROBE_LABELS:PUBLISHER_LABELS)||job.needs!=='admission-gate'||
      condition(job.if)!==(production?PUBLISHER_JOB_CONDITION:probe?PUBLISHER_PROBE_CONDITION:PUBLISHER_QUALIFY_CONDITION)))
      bad('exact one-shot route/gate/main/Owner/mode condition');
    // 现行 source（fleet）只认新环境 whimwren-release，与 fleetRollbackJob 同口径；只有两条历史 source 接受旧名。
    if(production&&(fleet?job.environment!=='whimwren-release':!RELEASE_ENVIRONMENT.includes(job.environment)))bad('production environment');
    const digests={};
    for(const step of job.steps) {
      if(!plain(step)||step.uses!==undefined&&step.run!==undefined)bad('step form');
      if(step.run===undefined)continue;
      if(typeof step.run!=='string'||!step.run.trim())bad('empty command');
      const name=step.name??('Run '+step.run.split('\n')[0]);
      if(typeof name!=='string'||!name||name.includes('${{'))bad('command name');
      (digests[name]??=[]).push(hash(step.run.replace(/\r\n/g,'\n').trimEnd()));
    }
    if(!Object.keys(digests).length)bad('no actual primary command');
    commands[id]=digests;
  }
  if(fleet)fleetReplayJob(value.jobs[descriptor.replay_id]);
  if(fleet)fleetRollbackJob(value.jobs[descriptor.rollback_id],value.jobs[primary_ids[0]]);
  // Source hashes are raw UTF-8 Git bytes, including CRLF when present. No
  // normalized-content equivalence can authorize a different Git object.
  return {registration_status:'registered',purpose:descriptor.purpose,operation,source_kind,
    workflow_blob:workflowBlob(text),source_sha256:hash(text),source_yaml:text,workflow_definition:value,
    primary_ids:[...primary_ids],role_digests:Object.fromEntries(job_ids.map(id=>[id,accepted_roles.find(r=>r.job_id===id).definition_sha256])),
    command_digests:commands,gated:!legacy&&!fleet};
}

// Constraint 3: the replay job holds no credential and has no way to one. Its keys are exactly these six (so no environment,
// needs, uses, strategy, env, container or services); a hosted Windows image; read-only contents; the preflight Owner dispatch
// on main; one output, the replay step's evidence; no Secret or id-token in it and no expression in its steps; every action pinned to a
// full commit or in this repository's .github/actions; checkout keeps no credentials.
function fleetReplayJob(job) {
  if(!keys(job,REPLAY_KEYS)||job['runs-on']!==REPLAY_RUNNER||!Number.isInteger(job['timeout-minutes'])||job['timeout-minutes']<1||
    !same(job.permissions,{contents:'read'})||condition(job.if)!==PUBLISHER_REPLAY_CONDITION||!same(job.outputs,REPLAY_OUTPUTS)||
    !Array.isArray(job.steps)||!job.steps.length||REPLAY_CREDENTIAL.test(JSON.stringify(job))||
    JSON.stringify(job.steps).includes('${{'))bad('exact fleet replay job');
  for(const step of job.steps) {
    if(!plain(step)||step.uses!==undefined&&step.run!==undefined)bad('exact fleet replay job');
    if(step.uses===undefined)continue;
    if(typeof step.uses!=='string'||!(PINNED_ACTION.test(step.uses)||LOCAL_ACTION.test(step.uses)))bad('exact fleet replay job');
    if(step.uses.includes('/checkout@')&&step.with?.['persist-credentials']!==false)bad('exact fleet replay job');
  }
}

// Task 57445713 (方案甲): the rollback job runs after the release job only when it handed the rollback over, a cancellation
// included (always()); on the hosted Ubuntu image, in the production environment, with a read-only token. Its keys are exactly
// these eight (so no env, concurrency, strategy, container, services or uses). Exactly one step holds a credential, and it is
// the deploy token as CLOUDFLARE_API_TOKEN; the release job's outputs are exactly the hand-over step's two. Every action is
// pinned to a full commit or in this repository's .github/actions; checkout keeps no credentials.
function fleetRollbackJob(job,release) {
  if(!keys(job,ROLLBACK_KEYS)||job.needs!=='release'||condition(job.if)!==PUBLISHER_ROLLBACK_CONDITION||
    job['runs-on']!=='ubuntu-24.04'||!Number.isInteger(job['timeout-minutes'])||job['timeout-minutes']<1||
    job.environment!=='whimwren-release'||!same(job.permissions,{contents:'read'})||!plain(release)||
    !same(release.outputs,ROLLBACK_OUTPUTS)||!Array.isArray(job.steps)||!job.steps.length)bad('exact fleet rollback job');
  const {steps,...rest}=job;
  if(ROLLBACK_CREDENTIAL.test(JSON.stringify(rest)))bad('exact fleet rollback job');
  const holders=steps.filter(step=>ROLLBACK_CREDENTIAL.test(JSON.stringify(step)));
  if(holders.length!==1)bad('exact fleet rollback job');
  const {env,...holder}=holders[0];
  if(!plain(env)||ROLLBACK_CREDENTIAL.test(JSON.stringify(holder))||env.CLOUDFLARE_API_TOKEN!==ROLLBACK_TOKEN||
    Object.entries(env).some(([name,value])=>name!=='CLOUDFLARE_API_TOKEN'&&ROLLBACK_CREDENTIAL.test(String(value))))
    bad('exact fleet rollback job');
  for(const step of steps) {
    if(!plain(step)||step.uses!==undefined&&step.run!==undefined)bad('exact fleet rollback job');
    if(step.uses===undefined)continue;
    if(typeof step.uses!=='string'||!(PINNED_ACTION.test(step.uses)||LOCAL_ACTION.test(step.uses)))bad('exact fleet rollback job');
    if(step.uses.includes('/checkout@')&&step.with?.['persist-credentials']!==false)bad('exact fleet rollback job');
  }
}

// Constraint 5: the release job fails unless the replay job succeeded, before any step reads its evidence. One step reads the
// replay job's result, in the fleet preflight only, with no continue-on-error, and its script is exactly REQUIRE_REPLAY_SCRIPT.
function fleetRequiresReplay(job) {
  const reads=step=>JSON.stringify(step).includes('needs.'+PUBLISHER_REPLAY_JOB+'.');
  const at=job.steps.findIndex(reads),gate=job.steps[at];
  if(at<0||!keys(gate.env,['REPLAY_RESULT'])||gate.env.REPLAY_RESULT!==REPLAY_RESULT||condition(gate.if)!==PREFLIGHT_STEP_CONDITION||
    gate['continue-on-error']!==undefined||typeof gate.run!=='string'||
    gate.run.replace(/\r\n/g,'\n').trim()!==REQUIRE_REPLAY_SCRIPT||
    job.steps.slice(at+1).some(step=>reads(step)&&(JSON.stringify(step).includes(REPLAY_RESULT)||
      condition(step.if)!==PREFLIGHT_STEP_CONDITION))||
    job.steps.some(step=>JSON.stringify(step).includes('steps.replay.')))bad('fleet release requires the replay');
  const evidence=job.steps.filter(step=>JSON.stringify(step).includes('needs.'+PUBLISHER_REPLAY_JOB+'.outputs'));
  if(evidence.length!==1||evidence[0].env?.FLEET_INTERFACE_RESULT!==REPLAY_EVIDENCE)bad('fleet release requires the replay');
}

export function registeredPublisherSource(registry,file,text,{repository='tdoljyj/cross-memory-system'}={}) {
  try {
    if(!keys(registry,['schema','repository','default_branch','workflows','roles'])||
      !PUBLISHER_SOURCE_SCHEMAS.includes(registry.schema)||registry.repository!==repository||registry.default_branch!=='main'||
      !plain(registry.workflows)||!plain(registry.roles)||
      Object.keys(registry.workflows).some(p=>!Object.hasOwn(PUBLISHER_FILES,p))||
      !same(Object.keys(registry.roles).sort(),Object.keys(registry.workflows).sort()))return unknown('publisher catalogue identity');
    const root=registry.workflows[file],roles=registry.roles[file];
    if(!PUBLISHER_FILES[file]||!keys(root,['registration_status','sources'])||root.registration_status!=='registered'||
      !Array.isArray(root.sources)||root.sources.length<1||root.sources.length>3||!plain(roles)||typeof text!=='string')
      return unknown('publisher catalogue bounds');
    if(root.sources.some(s=>!plain(s)||!sha.test(s.workflow_blob??'')||!digest.test(s.source_sha256??''))||
      new Set(root.sources.map(s=>s.workflow_blob)).size!==root.sources.length||
      !same(Object.keys(roles).sort(),root.sources.map(s=>s.workflow_blob).sort()))return unknown('publisher source/role set');
    const blob=workflowBlob(text),matches=root.sources.filter(s=>s.workflow_blob===blob);
    if(matches.length!==1)return unknown('exact publisher source absent; re-pin with '+PUBLISHER_SOURCE_PIN_FIX);
    const entry=matches[0];
    if(entry.source_yaml!==text||entry.source_sha256!==hash(text))return unknown('publisher Git bytes differ; re-pin with '+PUBLISHER_SOURCE_PIN_FIX);
    const compiled=compilePublisherSource(file,text,{parseYaml:()=>entry.workflow_definition,
      accepted_roles:roles[blob],source_kind:entry.source_kind,operation:entry.operation});
    if(!same(compiled,entry))return unknown('publisher compiled Source/Role differs');
    return {passed:true,state:'qualified',scope:'registered_dispatch_source_only',profile:entry};
  } catch {return unknown('publisher source integrity');}
}

// This permission is only to retain a previously registered dispatch source in
// the complete PR directory walk, without counting it as a pull-request test.
export function registeredPublisherTransition(registry,file,headText,baseText,options={}) {
  if(!PUBLISHER_FILES[file]||headText===baseText)return unknown('not a publisher transition');
  const head=registeredPublisherSource(registry,file,headText,options);
  if(!head.passed||head.profile.source_kind!=='gated_successor')return unknown('publisher successor absent');
  if(baseText===null) {
    if(file!=='.github/workflows/clued-production-publisher-qualification.yml'||head.profile.operation!=='install_workflow')return unknown('exact qualification installation required');
  } else {
    if(head.profile.operation!=='modify_workflow')return unknown('exact modification Source operation required');
    const base=registeredPublisherSource(registry,file,baseText,options);
    if(!base.passed)return unknown('publisher predecessor absent');
  }
  return head;
}
