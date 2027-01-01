import type { ExistingBindingRpc, CanonicalRef } from './model-domain-rpc-source.mjs';
export const M2_ISSUE_RPC: 'whimwren_model_m2_qualification_issue_candidate';
export const M2_REFS_RPC: 'whimwren_model_m2_qualification_refs_candidate';
export const M2_ADOPTED_CANDIDATE_SHA256: '0ceb6352ce110a19932b6c1279d4a3ba549053c92bff77cc28942ee38b7f62e3';
export const M2_AUTHORITY_EFFECT: 'M2_REFERENCE_BASELINE_QUALIFICATION_ONLY';
export interface M2FixedCandidateBinding {
 readonly calibrator_revision: string; readonly candidate_revision_sha256: string; readonly prompt_revision: string;
 readonly schema_revision: string; readonly scorer_revision: string; readonly threshold_policy_revision: string;
 readonly workflow_revision: string;
}
export interface M2QualificationInput {
 readonly fixed_candidate_binding: M2FixedCandidateBinding; readonly idempotency_key: string;
 readonly profile_record_id: string; readonly receipt_record_id: string; readonly permission_record_id: string;
}
export interface M2IssueResult {
 readonly status:'COMMITTED_NON_PRODUCTION_M2_QUALIFICATION_ARTIFACTS_ONLY';
 readonly actual_execution:'CANONICAL_RECORD_MUTATION';
 readonly experiment_profile_ref:CanonicalRef;readonly domain_authority_receipt_ref:CanonicalRef;readonly data_permission_ref:CanonicalRef;
 readonly canonical_receipt_ids: readonly string[];readonly canonical_event_ids: readonly string[];
 readonly evaluated_at:string;readonly authority_effect:'M2_REFERENCE_BASELINE_QUALIFICATION_ONLY';
 readonly training_or_data_use_authorized:false;readonly data_gate:'NOT_ISSUED';readonly private_actor_fields_exposed:false;
}
export interface M2RefsResult {
 readonly status:'M2_DOMAIN_AUTHORITY_VALID';
 readonly profile_id:string;readonly authority_effect:'M2_REFERENCE_BASELINE_QUALIFICATION_ONLY';
 readonly experiment_profile_ref:CanonicalRef;readonly domain_authority_receipt_ref:CanonicalRef;readonly data_permission_ref:CanonicalRef;
}
export class M2QualificationInputDenied extends Error { constructor(); }
export class M2IssueExecutionDenied extends Error { constructor(); }
export class M2IssueCompletionUnknown extends Error { constructor(); }
export class M2RefsDenied extends Error { constructor(); }
export function issueM2Qualification(rpc:ExistingBindingRpc,input:unknown,clock?:()=>number):Promise<Readonly<M2IssueResult>>;
export function readM2QualificationRefs(rpc:ExistingBindingRpc,input:unknown):Promise<Readonly<M2RefsResult>>;