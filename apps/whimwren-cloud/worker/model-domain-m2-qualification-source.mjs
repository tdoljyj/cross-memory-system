// M2 qualification issuance source adapter (migration 20270101040000). Existing
// Binding RPC closure only: no routes/tools/credentials/permission. The exact
// input, the adopted candidate pin and the result whitelist mirror the SQL
// issuer/validator; the Worker adds no authority of its own.
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const hex=/^[0-9a-f]{64}$/;
export const M2_ISSUE_RPC='whimwren_model_m2_qualification_issue_candidate';
export const M2_REFS_RPC='whimwren_model_m2_qualification_refs_candidate';
// Adopted fixed candidate baseline (decision d256f10a pins this revision).
export const M2_ADOPTED_CANDIDATE_SHA256='0ceb6352ce110a19932b6c1279d4a3ba549053c92bff77cc28942ee38b7f62e3';
export const M2_AUTHORITY_EFFECT='M2_REFERENCE_BASELINE_QUALIFICATION_ONLY';
const bindingKeys=['calibrator_revision','candidate_revision_sha256','prompt_revision','schema_revision','scorer_revision','threshold_policy_revision','workflow_revision'];
const issueKeys=['fixed_candidate_binding','idempotency_key','permission_record_id','profile_record_id','receipt_record_id'];
const refsInputKeys=['profile_record_id'];
const issueResultKeys=['status','actual_execution','experiment_profile_ref','domain_authority_receipt_ref','data_permission_ref',
 'canonical_receipt_ids','canonical_event_ids','evaluated_at','authority_effect','training_or_data_use_authorized','data_gate','private_actor_fields_exposed'];
const refsResultKeys=['status','profile_id','authority_effect','experiment_profile_ref','domain_authority_receipt_ref','data_permission_ref'];
function exact(value,keys){
 if(!value||typeof value!=='object'||Array.isArray(value)||![Object.prototype,null].includes(Object.getPrototypeOf(value)))return false;
 const own=Reflect.ownKeys(value);
 return own.length===keys.length&&own.every(k=>typeof k==='string'&&keys.includes(k)&&
  Object.getOwnPropertyDescriptor(value,k)?.enumerable===true&&
  Object.hasOwn(Object.getOwnPropertyDescriptor(value,k),'value'));
}
const ref=v=>exact(v,['id','version','content_hash'])&&typeof v.id==='string'&&uuid.test(v.id)&&
 Number.isSafeInteger(v.version)&&v.version===1&&typeof v.content_hash==='string'&&hex.test(v.content_hash);
function recent(value,now){
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/.test(value))return false;
 const parsed=Date.parse(value);return Number.isSafeInteger(now)&&Number.isFinite(parsed)&&parsed<=now&&now-parsed<=300000;
}
export class M2QualificationInputDenied extends Error{constructor(){super('M2_QUALIFICATION_EXACT_INPUT_REQUIRED');this.name='M2QualificationInputDenied';}}
export class M2IssueExecutionDenied extends Error{constructor(){super('M2_ISSUE_DATABASE_TRANSACTION_REJECTED');this.name='M2IssueExecutionDenied';}}
export class M2IssueCompletionUnknown extends Error{constructor(){super('M2_ISSUE_COMPLETION_UNVERIFIED_INSPECT_ORIGINAL_RECEIPTS_DO_NOT_RETRY');this.name='M2IssueCompletionUnknown';}}
export class M2RefsDenied extends Error{constructor(){super('M2_QUALIFICATION_READ_DENIED_OR_INVALID');this.name='M2RefsDenied';}}
export async function issueM2Qualification(rpc,input,clock=()=>Date.now()){
 if(typeof rpc!=='function'||!exact(input,issueKeys)||!exact(input.fixed_candidate_binding,bindingKeys)||
  !bindingKeys.every(k=>typeof input.fixed_candidate_binding[k]==='string'&&input.fixed_candidate_binding[k]!=='')||
  input.fixed_candidate_binding.candidate_revision_sha256!==M2_ADOPTED_CANDIDATE_SHA256||
  typeof input.idempotency_key!=='string'||input.idempotency_key.length<8||input.idempotency_key.length>100||
  !['profile_record_id','receipt_record_id','permission_record_id'].every(k=>typeof input[k]==='string'&&uuid.test(input[k]))||
  new Set([input.profile_record_id,input.receipt_record_id,input.permission_record_id]).size!==3)throw new M2QualificationInputDenied();
 // Do not read the Owner grant state inside this write invocation. The SQL
 // transaction checks the exact single-use Native grant before its first write;
 // callers may invoke the separate read-only refs tool after issuance.
 const request=structuredClone(input);let result;
 try{result=await rpc(M2_ISSUE_RPC,request);}catch(error){
  // Only the owned Worker transport can classify a definite database rollback.
  // A caller-shaped status/code object or any transport uncertainty is not proof.
  if(error instanceof M2IssueExecutionDenied)throw error;
  throw new M2IssueCompletionUnknown();
 }
 if(!exact(result,issueResultKeys)||result.status!=='COMMITTED_NON_PRODUCTION_M2_QUALIFICATION_ARTIFACTS_ONLY'||
  result.actual_execution!=='CANONICAL_RECORD_MUTATION'||
  !ref(result.experiment_profile_ref)||result.experiment_profile_ref.id!==request.profile_record_id||
  !ref(result.domain_authority_receipt_ref)||result.domain_authority_receipt_ref.id!==request.receipt_record_id||
  !ref(result.data_permission_ref)||result.data_permission_ref.id!==request.permission_record_id||
  !Array.isArray(result.canonical_receipt_ids)||result.canonical_receipt_ids.length!==3||
  !result.canonical_receipt_ids.every(v=>typeof v==='string'&&uuid.test(v))||new Set(result.canonical_receipt_ids).size!==3||
  !Array.isArray(result.canonical_event_ids)||result.canonical_event_ids.length!==3||
  !result.canonical_event_ids.every(v=>typeof v==='string'&&/^[1-9][0-9]{0,18}$/.test(v)&&BigInt(v)<=9223372036854775807n)||
  new Set(result.canonical_event_ids).size!==3||!recent(result.evaluated_at,clock())||
  result.authority_effect!==M2_AUTHORITY_EFFECT||result.training_or_data_use_authorized!==false||
  result.data_gate!=='NOT_ISSUED'||result.private_actor_fields_exposed!==false)throw new M2IssueCompletionUnknown();
 return structuredClone(result);
}
export async function readM2QualificationRefs(rpc,input){
 if(typeof rpc!=='function'||!exact(input,refsInputKeys)||typeof input.profile_record_id!=='string'||
  !uuid.test(input.profile_record_id))throw new M2RefsDenied();
 let result;try{result=await rpc(M2_REFS_RPC,structuredClone(input));}catch{throw new M2RefsDenied();}
 if(!exact(result,refsResultKeys)||result.status!=='M2_DOMAIN_AUTHORITY_VALID'||
  typeof result.profile_id!=='string'||result.profile_id===''||
  result.authority_effect!==M2_AUTHORITY_EFFECT||
  !ref(result.experiment_profile_ref)||result.experiment_profile_ref.id!==input.profile_record_id||
  !ref(result.domain_authority_receipt_ref)||!ref(result.data_permission_ref))throw new M2RefsDenied();
 return structuredClone(result);
}