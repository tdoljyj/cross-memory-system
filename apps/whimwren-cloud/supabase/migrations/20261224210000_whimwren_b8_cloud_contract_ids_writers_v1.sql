-- Whimwren rename B8, cloud storage step 2 ("writers emit the new name"), task 489152fa.
--
-- After 20261223150000 every reader accepts clued.<x> and whimwren.<x>. This file switches the database writers of
-- storage / resource-center contract ids to whimwren.<x> (same suffix): returned contract objects, stored ids
-- (profile policy_version / profile_version / cloud_runtime, policy scope_contract and disclosure_version, read
-- access disclosure_version, persisted verification, owner-lifecycle authority requests), the disclosure versions the
-- describe actions hand to the page, and the protocol column default. Readers keep accepting both forms.
-- Patched in place on the live bodies like 20261223150000 (anchor text and its exact count are checked; a body that
-- already holds the replacement is skipped, so the file can run again).
--
-- Hash inputs (a writer only switches where no existing row's digest or signature is recomputed from it):
-- * storage_policy_scope_digest_v3 now hashes the scope id it is given (clued.* or whimwren.* scope/2 or scope/3) and
--   the profile's policy_version normalised to the same family. Every evaluator recomputes the digest from the
--   policy's own stored scope_contract, so an existing clued policy still hashes 'clued.storage-account-scope/N' and
--   the clued policy_version (unchanged bytes, unchanged digest) even after its profile row is respelled; a new
--   policy is written as whimwren.storage-account-scope/N and hashed over whimwren ids. Onboarding and reconnect write
--   scope/2 policies through v3 with the whimwren id instead of relying on the clued column default.
-- * storage_policy_scope_digest_v2 (the clued scope/2 hash) only gains the same normalisation; its bytes for every
--   stored clued policy are unchanged.
-- * Not changed: storage_client_redirect_identity_v3, storage_client_request_digest_v2, the inline staging digest,
--   the transition inventory (hashed into signed manifests), the scope_contract column default (the reviewed policy
--   transition inserts with the v2 digest), the expected objects compared with storage_contract_ids_fold_v1 (they
--   are also hashed into provider-attempt receipts), and the ids inside m1 receipt requests
--   (storage_master_initialize_v1, the onboarding read receipt): a replay of an idempotency key committed before
--   this file must hash to the same request, or it is refused as IDEMPOTENCY_KEY_CONFLICT.
-- * CAS digests recomputed from live state (master status_digest, directory probe descriptor) change once for a
--   flow in flight across this file; that flow is refused as stale and the next read carries the new digest.
set local lock_timeout = '5s';
set local search_path = public, extensions;

create or replace function pg_temp.b8w_patch(sig text, anchor text, replacement text, times integer) returns void
language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure);
begin
  if (length(body) - length(replace(body, replacement, ''))) = length(replacement) * times then return; end if;
  if (length(body) - length(replace(body, anchor, ''))) <> length(anchor) * times then
    raise exception 'whimwren_b8w_anchor_mismatch: % / %', sig, left(anchor, 80);
  end if;
  execute replace(body, anchor, replacement);
end $fn$;

-- whimwren_resource_center_admin_v1
select pg_temp.b8w_patch($p$whimwren_resource_center_admin_v1(uuid,jsonb)$p$,
  $p$'clued.resource-center-mutation-policy/1',v_root,$p$,
  $p$'whimwren.resource-center-mutation-policy/1',v_root,$p$, 1);
-- whimwren_storage_access_digest_attention_v1
select pg_temp.b8w_patch($p$whimwren_storage_access_digest_attention_v1(jsonb)$p$,
  $p$jsonb_build_object('contract','clued.storage-access-digest-attention/1'$p$,
  $p$jsonb_build_object('contract','whimwren.storage-access-digest-attention/1'$p$, 1);
-- whimwren_storage_budget_v1
select pg_temp.b8w_patch($p$whimwren_storage_budget_v1(jsonb)$p$,
  $p$jsonb_build_object('contract','clued.storage-budget/1'$p$,
  $p$jsonb_build_object('contract','whimwren.storage-budget/1'$p$, 1);
-- whimwren_storage_cloud_qualify_v1
select pg_temp.b8w_patch($p$whimwren_storage_cloud_qualify_v1(uuid,jsonb)$p$,
  $p$runtime:=jsonb_build_object('contract','clued.storage-cloud-runtime/1'$p$,
  $p$runtime:=jsonb_build_object('contract','whimwren.storage-cloud-runtime/1'$p$, 1);
-- whimwren_storage_connections_v1
select pg_temp.b8w_patch($p$whimwren_storage_connections_v1(text)$p$,
  $p$jsonb_build_object('contract','clued.storage-connections/1'$p$,
  $p$jsonb_build_object('contract','whimwren.storage-connections/1'$p$, 1);
-- ii_priv_storage_read_reserve_v1
select pg_temp.b8w_patch($p$whimwren_private.ii_priv_storage_read_reserve_v1(text,text,jsonb)$p$,
  $p$jsonb_build_object('contract','clued.storage-read-reservation/1'$p$,
  $p$jsonb_build_object('contract','whimwren.storage-read-reservation/1'$p$, 2);
-- ii_pub_clued_storage_cloud_worker_v1
select pg_temp.b8w_patch($p$whimwren_private.ii_pub_clued_storage_cloud_worker_v1(text,jsonb)$p$,
  $p$jsonb_build_object('contract','clued.storage-job-execution/1'$p$,
  $p$jsonb_build_object('contract','whimwren.storage-job-execution/1'$p$, 2);
-- ii_pub_clued_storage_policy_transition_v2
select pg_temp.b8w_patch($p$whimwren_private.ii_pub_clued_storage_policy_transition_v2(text,jsonb)$p$,
  $p$jsonb_build_object('contract','clued.storage-policy-transition-status/2'$p$,
  $p$jsonb_build_object('contract','whimwren.storage-policy-transition-status/2'$p$, 1);
-- ii_pub_clued_storage_read_v1
select pg_temp.b8w_patch($p$whimwren_private.ii_pub_clued_storage_read_v1(text,text,jsonb)$p$,
  $p$jsonb_build_object('contract','clued.storage-read-admission/1'$p$,
  $p$jsonb_build_object('contract','whimwren.storage-read-admission/1'$p$, 1);
-- ii_pub_clued_storage_staging_v1
select pg_temp.b8w_patch($p$whimwren_private.ii_pub_clued_storage_staging_v1(text,text,jsonb)$p$,
  $p$jsonb_build_object('contract','clued.storage-staging/1'$p$,
  $p$jsonb_build_object('contract','whimwren.storage-staging/1'$p$, 1);
-- storage_client_capability_admin_v2
select pg_temp.b8w_patch($p$whimwren_private.storage_client_capability_admin_v2(jsonb)$p$,
  $p$summary:=jsonb_build_object('contract','clued.storage-client-qualification/2'$p$,
  $p$summary:=jsonb_build_object('contract','whimwren.storage-client-qualification/2'$p$, 1);
-- storage_cloud_before_registration_v1
select pg_temp.b8w_patch($p$whimwren_private.storage_cloud_before_registration_v1(text,jsonb)$p$,
  $p$jsonb_build_object('contract','clued.storage-job-execution/1'$p$,
  $p$jsonb_build_object('contract','whimwren.storage-job-execution/1'$p$, 3);
-- storage_current_registration_plan_v1
select pg_temp.b8w_patch($p$whimwren_private.storage_current_registration_plan_v1(text,uuid,uuid)$p$,
  $p$'registration_plan',jsonb_build_object('contract','clued.storage-registration-plan/1'$p$,
  $p$'registration_plan',jsonb_build_object('contract','whimwren.storage-registration-plan/1'$p$, 1);
-- storage_legacy_create_registration_plan_v1
select pg_temp.b8w_patch($p$whimwren_private.storage_legacy_create_registration_plan_v1(text,uuid,uuid)$p$,
  $p$'registration_plan',jsonb_build_object('contract','clued.storage-registration-plan/1'$p$,
  $p$'registration_plan',jsonb_build_object('contract','whimwren.storage-registration-plan/1'$p$, 1);
-- storage_demand_prepare_v1
select pg_temp.b8w_patch($p$whimwren_private.storage_demand_prepare_v1(text,uuid,text,text,uuid,jsonb)$p$,
  $p$jsonb_build_object('contract','clued.storage-demand-preflight/1'$p$,
  $p$jsonb_build_object('contract','whimwren.storage-demand-preflight/1'$p$, 1);
-- storage_directory_descriptor_v1
select pg_temp.b8w_patch($p$whimwren_private.storage_directory_descriptor_v1(uuid,uuid)$p$,
  $p$'contract','clued.storage-directory-layout/1'$p$,
  $p$'contract','whimwren.storage-directory-layout/1'$p$, 1);
-- storage_recovery_reader_v1
select pg_temp.b8w_patch($p$whimwren_private.storage_recovery_reader_v1(text,uuid,uuid,uuid)$p$,
  $p$reader:=jsonb_build_object('contract','clued.storage-recovery-reader/1'$p$,
  $p$reader:=jsonb_build_object('contract','whimwren.storage-recovery-reader/1'$p$, 1);
-- storage_recovery_reader_snapshot_v1
select pg_temp.b8w_patch($p$whimwren_private.storage_recovery_reader_snapshot_v1(text,uuid,uuid,uuid)$p$,
  $p$reader:=jsonb_build_object('contract','clued.storage-recovery-reader/1'$p$,
  $p$reader:=jsonb_build_object('contract','whimwren.storage-recovery-reader/1'$p$, 1);
-- storage_registration_program_authority_v1
select pg_temp.b8w_patch($p$whimwren_private.storage_registration_program_authority_v1(text,uuid,uuid,uuid)$p$,
  $p$authority:=jsonb_build_object('contract','clued.storage-registration-program-authority/1'$p$,
  $p$authority:=jsonb_build_object('contract','whimwren.storage-registration-program-authority/1'$p$, 1);
-- storage_registration_recovery_v1
select pg_temp.b8w_patch($p$whimwren_private.storage_registration_recovery_v1(text,jsonb)$p$,
  $p$jsonb_build_object('contract','clued.storage-registration-recovery/1'$p$,
  $p$jsonb_build_object('contract','whimwren.storage-registration-recovery/1'$p$, 19);
-- storage_conflict_verified_v1
select pg_temp.b8w_patch($p$whimwren_private.storage_conflict_verified_v1(text,jsonb)$p$,
  $p$saved:=jsonb_build_object('contract','clued.storage-persisted-verification/3'$p$,
  $p$saved:=jsonb_build_object('contract','whimwren.storage-persisted-verification/3'$p$, 1);
select pg_temp.b8w_patch($p$whimwren_private.storage_conflict_verified_v1(text,jsonb)$p$,
  $p$'observed_by','clued.storage-adopt-verified/1'$p$,
  $p$'observed_by','whimwren.storage-adopt-verified/1'$p$, 1);
-- storage_verified_before_conflict_v1
select pg_temp.b8w_patch($p$whimwren_private.storage_verified_before_conflict_v1(text,jsonb)$p$,
  $p$saved:=jsonb_build_object('contract','clued.storage-persisted-verification/3'$p$,
  $p$saved:=jsonb_build_object('contract','whimwren.storage-persisted-verification/3'$p$, 1);
select pg_temp.b8w_patch($p$whimwren_private.storage_verified_before_conflict_v1(text,jsonb)$p$,
  $p$'observed_by','clued.storage-adopt-verified/1'$p$,
  $p$'observed_by','whimwren.storage-adopt-verified/1'$p$, 1);
-- storage_normal_use_write_v1
select pg_temp.b8w_patch($p$whimwren_private.storage_normal_use_write_v1(uuid,uuid,uuid,uuid,boolean,text,whimwren_audit_receipts,text,text)$p$,
  $p$case when p_enable then p_disclosure else 'clued.storage-read-disclosure/1' end$p$,
  $p$case when p_enable then p_disclosure else 'whimwren.storage-read-disclosure/1' end$p$, 1);
-- storage_master_snapshot_v1
select pg_temp.b8w_patch($p$whimwren_private.storage_master_snapshot_v1(uuid,uuid)$p$,
  $p$snapshot:=jsonb_build_object('contract','clued.storage-master-control/1'$p$,
  $p$snapshot:=jsonb_build_object('contract','whimwren.storage-master-control/1'$p$, 1);
select pg_temp.b8w_patch($p$whimwren_private.storage_master_snapshot_v1(uuid,uuid)$p$,
  $p$'master_generation',coalesce(gate.generation,0),'disclosure_version','clued.storage-master-disclosure/1'$p$,
  $p$'master_generation',coalesce(gate.generation,0),'disclosure_version','whimwren.storage-master-disclosure/1'$p$, 1);
-- whimwren_resource_center_authority_v1
select pg_temp.b8w_patch($p$whimwren_resource_center_authority_v1(text,jsonb)$p$,
  $p$and policy_version=p_request->>'policy_version';$p$,
  $p$and regexp_replace(policy_version,'^clued\.(storage-|resource-center-)','whimwren.\1')=regexp_replace(p_request->>'policy_version','^clued\.(storage-|resource-center-)','whimwren.\1');$p$, 1);
-- whimwren_storage_normal_use_v1
select pg_temp.b8w_patch($p$whimwren_storage_normal_use_v1(jsonb)$p$,
  $p$disclosure constant text:='clued.storage-normal-use-disclosure/1';$p$,
  $p$disclosure constant text:='whimwren.storage-normal-use-disclosure/1';$p$, 1);
select pg_temp.b8w_patch($p$whimwren_storage_normal_use_v1(jsonb)$p$,
  $p$regexp_replace(p_input->>'disclosure_version','^whimwren\.(storage-|resource-center-)','clued.\1')$p$,
  $p$regexp_replace(p_input->>'disclosure_version','^clued\.(storage-|resource-center-)','whimwren.\1')$p$, 1);
select pg_temp.b8w_patch($p$whimwren_storage_normal_use_v1(jsonb)$p$,
  $p$'full_scope_disclosure_version','clued.storage-full-scope-disclosure/1'$p$,
  $p$'full_scope_disclosure_version','whimwren.storage-full-scope-disclosure/1'$p$, 1);
-- whimwren_storage_read_access_v1
select pg_temp.b8w_patch($p$whimwren_storage_read_access_v1(jsonb)$p$,
  $p$disclosure constant text:='clued.storage-read-disclosure/1';$p$,
  $p$disclosure constant text:='whimwren.storage-read-disclosure/1';$p$, 1);
select pg_temp.b8w_patch($p$whimwren_storage_read_access_v1(jsonb)$p$,
  $p$content_disclosure constant text:='clued.storage-read-content-disclosure/1';$p$,
  $p$content_disclosure constant text:='whimwren.storage-read-content-disclosure/1';$p$, 1);
select pg_temp.b8w_patch($p$whimwren_storage_read_access_v1(jsonb)$p$,
  $p$regexp_replace(p_input->>'disclosure_version','^whimwren\.(storage-|resource-center-)','clued.\1')$p$,
  $p$regexp_replace(p_input->>'disclosure_version','^clued\.(storage-|resource-center-)','whimwren.\1')$p$, 1);
-- whimwren_storage_write_access_v1
select pg_temp.b8w_patch($p$whimwren_storage_write_access_v1(jsonb)$p$,
  $p$constant text:='clued.storage-modify-disclosure/1';$p$,
  $p$constant text:='whimwren.storage-modify-disclosure/1';$p$, 1);
select pg_temp.b8w_patch($p$whimwren_storage_write_access_v1(jsonb)$p$,
  $p$constant text:='clued.storage-overwrite-disclosure/1';$p$,
  $p$constant text:='whimwren.storage-overwrite-disclosure/1';$p$, 1);
select pg_temp.b8w_patch($p$whimwren_storage_write_access_v1(jsonb)$p$,
  $p$constant text:='clued.storage-destructive-disclosure/1';$p$,
  $p$constant text:='whimwren.storage-destructive-disclosure/1';$p$, 1);
select pg_temp.b8w_patch($p$whimwren_storage_write_access_v1(jsonb)$p$,
  $p$constant text:='clued.storage-subtree-disclosure/1';$p$,
  $p$constant text:='whimwren.storage-subtree-disclosure/1';$p$, 1);
select pg_temp.b8w_patch($p$whimwren_storage_write_access_v1(jsonb)$p$,
  $p$regexp_replace(p_input->>'disclosure_version','^whimwren\.(storage-|resource-center-)','clued.\1')$p$,
  $p$regexp_replace(p_input->>'disclosure_version','^clued\.(storage-|resource-center-)','whimwren.\1')$p$, 1);
select pg_temp.b8w_patch($p$whimwren_storage_write_access_v1(jsonb)$p$,
  $p$storage_policy_scope_digest_v3(c.id,'clued.storage-account-scope/3',actions)$p$,
  $p$storage_policy_scope_digest_v3(c.id,'whimwren.storage-account-scope/3',actions)$p$, 1);
select pg_temp.b8w_patch($p$whimwren_storage_write_access_v1(jsonb)$p$,
  $p$else 'clued.storage-'||toggled||'-disabled/1' end;$p$,
  $p$else 'whimwren.storage-'||toggled||'-disabled/1' end;$p$, 1);
select pg_temp.b8w_patch($p$whimwren_storage_write_access_v1(jsonb)$p$,
  $p$policy.expires_at,
    'clued.storage-account-scope/3')$p$,
  $p$policy.expires_at,
    'whimwren.storage-account-scope/3')$p$, 1);
-- ii_pub_clued_storage_oauth_v1
select pg_temp.b8w_patch($p$whimwren_private.ii_pub_clued_storage_oauth_v1(text,jsonb)$p$,
  $p$normal_disclosure constant text:='clued.storage-normal-use-disclosure/1';$p$,
  $p$normal_disclosure constant text:='whimwren.storage-normal-use-disclosure/1';$p$, 1);
select pg_temp.b8w_patch($p$whimwren_private.ii_pub_clued_storage_oauth_v1(text,jsonb)$p$,
  $p$full_disclosure constant text:='clued.storage-full-scope-disclosure/1';$p$,
  $p$full_disclosure constant text:='whimwren.storage-full-scope-disclosure/1';$p$, 1);
select pg_temp.b8w_patch($p$whimwren_private.ii_pub_clued_storage_oauth_v1(text,jsonb)$p$,
  $p$regexp_replace(p_input->'normal_use'->>'disclosure_version','^whimwren\.(storage-|resource-center-)','clued.\1')$p$,
  $p$regexp_replace(p_input->'normal_use'->>'disclosure_version','^clued\.(storage-|resource-center-)','whimwren.\1')$p$, 1);
select pg_temp.b8w_patch($p$whimwren_private.ii_pub_clued_storage_oauth_v1(text,jsonb)$p$,
  $p$regexp_replace(coalesce(p_input->'full_scope'->>'disclosure_version',''),'^whimwren\.(storage-|resource-center-)','clued.\1') not in
      (full_disclosure,'clued.storage-master-disclosure/1')$p$,
  $p$regexp_replace(coalesce(p_input->'full_scope'->>'disclosure_version',''),'^clued\.(storage-|resource-center-)','whimwren.\1') not in
      (full_disclosure,'whimwren.storage-master-disclosure/1')$p$, 1);
-- storage_master_apply_v1
select pg_temp.b8w_patch($p$whimwren_private.storage_master_apply_v1(uuid,uuid,boolean,whimwren_audit_receipts,text)$p$,
  $p$storage_policy_scope_digest_v3(c.id,'clued.storage-account-scope/3',actions)$p$,
  $p$storage_policy_scope_digest_v3(c.id,'whimwren.storage-account-scope/3',actions)$p$, 1);
select pg_temp.b8w_patch($p$whimwren_private.storage_master_apply_v1(uuid,uuid,boolean,whimwren_audit_receipts,text)$p$,
  $p$'native_level_change','clued.storage-master-disclosure/1',p_r.id,p_r.id,'active',policy.expires_at,'clued.storage-account-scope/3')$p$,
  $p$'native_level_change','whimwren.storage-master-disclosure/1',p_r.id,p_r.id,'active',policy.expires_at,'whimwren.storage-account-scope/3')$p$, 1);
select pg_temp.b8w_patch($p$whimwren_private.storage_master_apply_v1(uuid,uuid,boolean,whimwren_audit_receipts,text)$p$,
  $p$      'clued.storage-master-disclosure/1',p_r.id,'normal/1'); end if;$p$,
  $p$      'whimwren.storage-master-disclosure/1',p_r.id,'normal/1'); end if;$p$, 1);
select pg_temp.b8w_patch($p$whimwren_private.storage_master_apply_v1(uuid,uuid,boolean,whimwren_audit_receipts,text)$p$,
  $p$      'disclosure_version','clued.storage-master-disclosure/1'),jsonb_build_object(c.id::text$p$,
  $p$      'disclosure_version','whimwren.storage-master-disclosure/1'),jsonb_build_object(c.id::text$p$, 1);
-- whimwren_storage_owner_lifecycle_v1
select pg_temp.b8w_patch($p$whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$return jsonb_build_object('contract','clued.storage-owner-lifecycle/1'$p$,
  $p$return jsonb_build_object('contract','whimwren.storage-owner-lifecycle/1'$p$, 1);
select pg_temp.b8w_patch($p$whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$jsonb_build_object('contract',case when whole_root then 'clued.storage-owner-root-lifecycle/2'
          else 'clued.storage-owner-root-lifecycle/1' end$p$,
  $p$jsonb_build_object('contract',case when whole_root then 'whimwren.storage-owner-root-lifecycle/2'
          else 'whimwren.storage-owner-root-lifecycle/1' end$p$, 1);
select pg_temp.b8w_patch($p$whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$digest:=whimwren_private.storage_policy_scope_digest_v2(fresh.id);$p$,
  $p$digest:=whimwren_private.storage_policy_scope_digest_v3(fresh.id,'whimwren.storage-account-scope/2',array['inspect','create_file','create_topic']);$p$, 1);
select pg_temp.b8w_patch($p$whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$consent_receipt_id,activation_receipt_id,state)
    values(u,fresh.id,fresh.provider,fresh.provider_subject,root,p.id,digest,1,fresh.source_decision_id,fresh.decision_version,
      'explicit_restore','clued.storage-owner-confirmation/1',l.receipt_id,r.id,'active') returning * into policy;$p$,
  $p$consent_receipt_id,activation_receipt_id,state,scope_contract)
    values(u,fresh.id,fresh.provider,fresh.provider_subject,root,p.id,digest,1,fresh.source_decision_id,fresh.decision_version,
      'explicit_restore','whimwren.storage-owner-confirmation/1',l.receipt_id,r.id,'active','whimwren.storage-account-scope/2') returning * into policy;$p$, 1);
select pg_temp.b8w_patch($p$whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$case when normal then 'clued.storage-normal-use-disclosure/1' end,r,'storage-reconnect-read:'$p$,
  $p$case when normal then 'whimwren.storage-normal-use-disclosure/1' end,r,'storage-reconnect-read:'$p$, 1);
select pg_temp.b8w_patch($p$whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$then jsonb_build_object('confirmation_contract','clued.storage-owner-confirmation/2',$p$,
  $p$then jsonb_build_object('confirmation_contract','whimwren.storage-owner-confirmation/2',$p$, 1);
-- storage_onboard_activate_v1
select pg_temp.b8w_patch($p$whimwren_private.storage_onboard_activate_v1(uuid,whimwren_private.storage_onboard_attempts_v1,whimwren_private.storage_oauth_apps_v1,jsonb)$p$,
  $p$values(u,project,'clued.storage-onboard/1','clued.resource-center-mutation-policy/1',$p$,
  $p$values(u,project,'whimwren.storage-onboard/1','whimwren.resource-center-mutation-policy/1',$p$, 1);
select pg_temp.b8w_patch($p$whimwren_private.storage_onboard_activate_v1(uuid,whimwren_private.storage_onboard_attempts_v1,whimwren_private.storage_oauth_apps_v1,jsonb)$p$,
  $p$runtime:=jsonb_build_object('contract','clued.storage-cloud-runtime/1'$p$,
  $p$runtime:=jsonb_build_object('contract','whimwren.storage-cloud-runtime/1'$p$, 1);
select pg_temp.b8w_patch($p$whimwren_private.storage_onboard_activate_v1(uuid,whimwren_private.storage_onboard_attempts_v1,whimwren_private.storage_oauth_apps_v1,jsonb)$p$,
  $p$digest:=whimwren_private.storage_policy_scope_digest_v2(c.id);$p$,
  $p$digest:=whimwren_private.storage_policy_scope_digest_v3(c.id,'whimwren.storage-account-scope/2',array['inspect','create_file','create_topic']);$p$, 1);
select pg_temp.b8w_patch($p$whimwren_private.storage_onboard_activate_v1(uuid,whimwren_private.storage_onboard_attempts_v1,whimwren_private.storage_oauth_apps_v1,jsonb)$p$,
  $p$    activation_receipt_id,state)
  values(u,c.id,c.provider,c.provider_subject,root,p.id,digest,1,decision,dv,'native_connection',o.disclosure_version,consent.id,r.id,'active')$p$,
  $p$    activation_receipt_id,state,scope_contract)
  values(u,c.id,c.provider,c.provider_subject,root,p.id,digest,1,decision,dv,'native_connection',o.disclosure_version,consent.id,r.id,'active','whimwren.storage-account-scope/2')$p$, 1);
select pg_temp.b8w_patch($p$whimwren_private.storage_onboard_activate_v1(uuid,whimwren_private.storage_onboard_attempts_v1,whimwren_private.storage_oauth_apps_v1,jsonb)$p$,
  $p$    case when normal then 'clued.storage-normal-use-disclosure/1' end,r,r.idempotency_key,'onboard');$p$,
  $p$    case when normal then 'whimwren.storage-normal-use-disclosure/1' end,r,r.idempotency_key,'onboard');$p$, 1);
-- storage_policy_scope_digest_v2
select pg_temp.b8w_patch($p$whimwren_private.storage_policy_scope_digest_v2(uuid)$p$,
  $p$p.cloud_runtime->>'contract' is distinct from 'clued.storage-cloud-runtime/1'$p$,
  $p$regexp_replace(p.cloud_runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-cloud-runtime/1'$p$, 1);
-- storage_policy_scope_digest_v3
select pg_temp.b8w_patch($p$whimwren_private.storage_policy_scope_digest_v3(uuid,text,text[])$p$,
  $p$p.cloud_runtime->>'contract' is distinct from 'clued.storage-cloud-runtime/1'$p$,
  $p$regexp_replace(p.cloud_runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-cloud-runtime/1'$p$, 1);
-- storage_policy_scope_digest_v2
select pg_temp.b8w_patch($p$whimwren_private.storage_policy_scope_digest_v2(uuid)$p$,
  $p$'profile_id',p.id,'policy_version',p.policy_version,'tracks',registered,$p$,
  $p$'profile_id',p.id,'policy_version',regexp_replace(p.policy_version,'^whimwren\.(storage-|resource-center-)','clued.\1'),'tracks',registered,$p$, 1);
-- storage_policy_scope_digest_v3
select pg_temp.b8w_patch($p$whimwren_private.storage_policy_scope_digest_v3(uuid,text,text[])$p$,
  $p$  if p_contract is distinct from 'clued.storage-account-scope/3' or p_actions is null or not whimwren_private.storage_write_actions_v1(p_actions) then
    return null; end if;$p$,
  $p$  if p_contract='whimwren.storage-account-scope/2' then
    if p_actions is distinct from array['inspect','create_file','create_topic']::text[] then return null; end if;
  elsif p_contract is distinct from 'clued.storage-account-scope/3' and p_contract is distinct from 'whimwren.storage-account-scope/3'
    or p_actions is null or not whimwren_private.storage_write_actions_v1(p_actions) then
    return null; end if;$p$, 1);
select pg_temp.b8w_patch($p$whimwren_private.storage_policy_scope_digest_v3(uuid,text,text[])$p$,
  $p$jsonb_build_object('contract','clued.storage-account-scope/3',$p$,
  $p$jsonb_build_object('contract',p_contract,$p$, 1);
select pg_temp.b8w_patch($p$whimwren_private.storage_policy_scope_digest_v3(uuid,text,text[])$p$,
  $p$'profile_id',p.id,'policy_version',p.policy_version,'tracks',registered,$p$,
  $p$'profile_id',p.id,'policy_version',case when p_contract like 'whimwren.%' then regexp_replace(p.policy_version,'^clued\.(storage-|resource-center-)','whimwren.\1') else regexp_replace(p.policy_version,'^whimwren\.(storage-|resource-center-)','clued.\1') end,'tracks',registered,$p$, 1);

-- Column default: protocol is written by default and read nowhere; the CHECK accepts both forms.
alter table whimwren_private.storage_client_capabilities_v2 alter column protocol set default 'whimwren.storage-agent/1';

-- whimwren_resource_center_mutation_journal_v1: the kernel binds its own policy_version constant (clued.* until the
-- node side switches) while profiles written from here on hold whimwren.*; the column-to-binding comparison reads
-- both sides in one form (20261223150000 only folded comparisons with a literal).
select pg_temp.b8w_patch($p$whimwren_resource_center_mutation_journal_v1(uuid,jsonb)$p$,
  $p$v_exact_binding->>'policy_version' is distinct from v_profile.policy_version or$p$,
  $p$regexp_replace(v_exact_binding->>'policy_version','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from regexp_replace(v_profile.policy_version,'^whimwren\.(storage-|resource-center-)','clued.\1') or$p$, 1);

notify pgrst, 'reload schema';
