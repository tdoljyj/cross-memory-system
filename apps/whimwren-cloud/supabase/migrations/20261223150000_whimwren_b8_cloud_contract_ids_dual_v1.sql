-- Whimwren rename B8, cloud storage step 1 ("accept both"), task 489152fa.
--
-- Everywhere the database CHECKs or COMPARES a storage / resource-center contract id, the whimwren.<x> form is now
-- accepted next to clued.<x> (same suffix). Writers are unchanged: every function and column default still writes
-- the clued.<x> value; a later slice switches the writers, and the contract step after that drops the old form.
-- Applied live (a push to main runs it): additive only, no row is rewritten, and each table lock is held for a
-- constraint swap on a table of a few dozen rows.
--
-- 1. storage_contract_ids_fold_v1(jsonb): a copy of a JSON value in which every string of the exact contract-id
--    shape whimwren.storage-<name>/<n> or whimwren.resource-center-<name>/<n> reads clued.<same>. Only used on the
--    left side of a whole-object comparison, so an object equals its expected clued.* object whichever form it uses.
-- 2. CHECK constraints that pin literal clued.* ids also accept the whimwren.* id (8 constraints, 6 tables).
-- 3. Functions: each scalar comparison `<value> = / <> / is [not] distinct from / [not] in / case ... when <clued id>`
--    compares regexp_replace(<value>,'^whimwren\.(storage-|resource-center-)','clued.\1') instead of <value>,
--    and each whole-object comparison of an id-carrying object compares storage_contract_ids_fold_v1(<value>).
--    Patched in place on the live body (anchor text and its exact count are checked first; a body that already
--    holds the replacement is skipped, so the file can run again). Nothing else in a body changes. The anchor set
--    was generated from the bodies production holds on 2026-12-23 (md5 of every prosrc equal to the full chain).
-- Not changed: ids that are hash inputs (storage_policy_scope_digest_v2/v3, storage_client_redirect_identity_v3,
-- storage_client_request_digest_v2, the inline staging digest in ii_pub_clued_storage_staging_v1, and the literal
-- scope id each caller passes to storage_policy_scope_digest_v3), and every writer (jsonb_build_object('contract',
-- ...), constants, insert values, column defaults).
set local lock_timeout = '5s';
-- Migrate mode can inherit search_path = '' from an earlier file in the same session; the bodies re-created below
-- name public objects unqualified, as they did when first created, so this transaction uses the platform default.
set local search_path = public, extensions;

create or replace function whimwren_private.storage_contract_ids_fold_v1(v jsonb) returns jsonb
language sql immutable strict parallel safe set search_path to '' as $fold$
  select case jsonb_typeof(v)
    when 'string' then case when (v #>> '{}') ~ '^whimwren\.(storage|resource-center)-[a-z0-9.-]+/[0-9]+$'
      then to_jsonb('clued.' || substr(v #>> '{}', 10)) else v end
    when 'object' then (select coalesce(jsonb_object_agg(e.key, whimwren_private.storage_contract_ids_fold_v1(e.value)), '{}'::jsonb)
      from jsonb_each(v) e)
    when 'array' then (select coalesce(jsonb_agg(whimwren_private.storage_contract_ids_fold_v1(a.value) order by a.n), '[]'::jsonb)
      from jsonb_array_elements(v) with ordinality a(value, n))
    else v end
$fold$;
revoke all on function whimwren_private.storage_contract_ids_fold_v1(jsonb) from public, anon, authenticated, service_role;

-- 2. CHECK constraints. Each one is swapped only from the exact definition production holds (md5 of
--    pg_get_constraintdef); one that already names whimwren. is left alone (a second run); anything else stops.
create or replace function pg_temp.b8c_check(tbl text, con text, old_md5 text, def text) returns void language plpgsql as $chk$
declare cur text;
begin
  select pg_get_constraintdef(k.oid) into cur from pg_constraint k
    where k.conrelid = ('whimwren_private.' || tbl)::regclass and k.conname = con;
  if cur is null then raise exception 'whimwren_b8c_constraint_missing: %.%', tbl, con; end if;
  if position('whimwren.' in cur) > 0 then return; end if;
  -- A test database built under the old names (no rename expand) prints clued_private where production prints
  -- whimwren_private; the pinned md5 is of the production text. Spelled in two parts so the tests' name translation
  -- leaves it alone.
  if md5(replace(cur, 'clued' || '_private.', 'whimwren' || '_private.')) <> old_md5 then raise exception 'whimwren_b8c_constraint_changed: %.%', tbl, con; end if;
  execute format('alter table whimwren_private.%I drop constraint %I, add constraint %I %s not valid', tbl, con, con, def);
  execute format('alter table whimwren_private.%I validate constraint %I', tbl, con);
end $chk$;

select pg_temp.b8c_check($p$resource_center_profiles_v1$p$, $p$resource_center_profiles_v1_policy_version_check$p$, $p$812cac9973028a9077ccd562560ac906$p$, $p$check (policy_version in ('clued.resource-center-mutation-policy/1','whimwren.resource-center-mutation-policy/1'))$p$);
select pg_temp.b8c_check($p$storage_account_policies_v2$p$, $p$storage_account_policies_v2_scope_contract_check$p$, $p$83bf8702adb450a61fcdf2ae256ba29b$p$, $p$check (scope_contract in ('clued.storage-account-scope/2','clued.storage-account-scope/3','whimwren.storage-account-scope/2','whimwren.storage-account-scope/3'))$p$);
select pg_temp.b8c_check($p$storage_account_policies_v2$p$, $p$storage_account_policies_v2_actions_check$p$, $p$432cbb1125124bfd24cdf3b4b49e8836$p$, $p$check (actions = array['inspect','create_file','create_topic'] or (scope_contract in ('clued.storage-account-scope/3','whimwren.storage-account-scope/3') and whimwren_private.storage_write_actions_v1(actions)))$p$);
select pg_temp.b8c_check($p$storage_client_capabilities_v2$p$, $p$storage_client_capabilities_v2_protocol_check$p$, $p$ffc650a5a677b4e74139c54e6ad5ec14$p$, $p$check (protocol in ('clued.storage-agent/1','whimwren.storage-agent/1'))$p$);
select pg_temp.b8c_check($p$storage_oauth_attempts_v1$p$, $p$storage_oauth_full_scope_v1$p$, $p$6d9763831b43e563b7170fdcab8b3039$p$, $p$check (requested_scope_profile is distinct from 'full' or (purpose = 'connection' and not normal_use_requested and (disclosure_version is null or disclosure_version in ('clued.storage-full-scope-disclosure/1','clued.storage-master-disclosure/1','whimwren.storage-full-scope-disclosure/1','whimwren.storage-master-disclosure/1'))))$p$);
select pg_temp.b8c_check($p$storage_oauth_attempts_v1$p$, $p$storage_oauth_master_intent_v1$p$, $p$7b88ed8658ee77e9ad00360c43132f97$p$, $p$check (not master_requested or (purpose = 'connection' and requested_scope_profile = 'full' and disclosure_version in ('clued.storage-master-disclosure/1','whimwren.storage-master-disclosure/1') and master_status_digest is not null))$p$);
select pg_temp.b8c_check($p$storage_onboard_attempts_v1$p$, $p$storage_onboard_attempts_v1_disclosure_version_check$p$, $p$dc3a1dacaba567ee6346a1ae128609d4$p$, $p$check (disclosure_version in ('clued.storage-onboard-disclosure/1','clued.storage-onboard-disclosure/2','whimwren.storage-onboard-disclosure/1','whimwren.storage-onboard-disclosure/2'))$p$);
select pg_temp.b8c_check($p$storage_policy_transition_manifests_v2$p$, $p$storage_policy_transition_manifests_v2_disclosure_version_check$p$, $p$4a1de22d0ba287b167fc2e8c8d8bf00d$p$, $p$check (disclosure_version in ('clued.storage-account-consent/2','whimwren.storage-account-consent/2'))$p$);

-- 3. Function comparisons. pg_temp.b8c_patch replaces `anchor` by `replacement` in the live definition when the
--    anchor occurs exactly `times` times; a body in which the replacement already occurs `times` times is skipped.
create or replace function pg_temp.b8c_patch(sig text, anchor text, replacement text, times integer) returns void
language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure);
begin
  if (length(body) - length(replace(body, replacement, ''))) = length(replacement) * times then return; end if;
  if (length(body) - length(replace(body, anchor, ''))) <> length(anchor) * times then
    raise exception 'whimwren_b8c_anchor_mismatch: % / %', sig, left(anchor, 80);
  end if;
  execute replace(body, anchor, replacement);
end $fn$;

-- whimwren_resource_center_authority_v1
select pg_temp.b8c_patch($p$public.whimwren_resource_center_authority_v1(text,jsonb)$p$,
  $p$   coalesce(p_request->>'policy_version','')<>'clued.resource-center-mutation-policy/1'$p$,
  $p$   regexp_replace(coalesce(p_request->>'policy_version',''),'^whimwren\.(storage-|resource-center-)','clued.\1')<>'clued.resource-center-mutation-policy/1'$p$, 1);
-- whimwren_storage_normal_use_v1
select pg_temp.b8c_patch($p$public.whimwren_storage_normal_use_v1(jsonb)$p$,
  $p$if p_input->>'disclosure_version' is distinct from disclosure then$p$,
  $p$if regexp_replace(p_input->>'disclosure_version','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from disclosure then$p$, 1);
-- whimwren_storage_onboard_v1
select pg_temp.b8c_patch($p$public.whimwren_storage_onboard_v1(text,jsonb)$p$,
  $p$if coalesce(p_input->>'disclosure_version','') not in ('clued.storage-onboard-disclosure/1'$p$,
  $p$if regexp_replace(coalesce(p_input->>'disclosure_version',''),'^whimwren\.(storage-|resource-center-)','clued.\1') not in ('clued.storage-onboard-disclosure/1'$p$, 1);
select pg_temp.b8c_patch($p$public.whimwren_storage_onboard_v1(text,jsonb)$p$,
  $p$if p_input->>'disclosure_version'='clued.storage-onboard-disclosure/2'$p$,
  $p$if regexp_replace(p_input->>'disclosure_version','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-onboard-disclosure/2'$p$, 1);
-- whimwren_storage_owner_lifecycle_v1
select pg_temp.b8c_patch($p$public.whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$en l.confirmation->>'contract'='clued.storage-owner-confirmation/4'$p$,
  $p$en regexp_replace(l.confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-owner-confirmation/4'$p$, 2);
select pg_temp.b8c_patch($p$public.whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$   l.confirmation->>'contract'='clued.storage-owner-confirmation/2'$p$,
  $p$   regexp_replace(l.confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-owner-confirmation/2'$p$, 1);
select pg_temp.b8c_patch($p$public.whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$nd m.authority_request->>'contract'='clued.storage-owner-root-lifecycle/2'$p$,
  $p$nd regexp_replace(m.authority_request->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-owner-root-lifecycle/2'$p$, 1);
select pg_temp.b8c_patch($p$public.whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$if l.confirmation-'snapshot' is distinct from jsonb_build_object($p$,
  $p$if whimwren_private.storage_contract_ids_fold_v1(l.confirmation-'snapshot') is distinct from jsonb_build_object($p$, 1);
select pg_temp.b8c_patch($p$public.whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$nd m.authority_request=jsonb_build_object('contract'$p$,
  $p$nd whimwren_private.storage_contract_ids_fold_v1(m.authority_request)=jsonb_build_object('contract'$p$, 1);
select pg_temp.b8c_patch($p$public.whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$ce(confirmation->>'contract'='clued.storage-owner-confirmation/2'$p$,
  $p$ce(regexp_replace(confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-owner-confirmation/2'$p$, 1);
select pg_temp.b8c_patch($p$public.whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$or confirmation is distinct from jsonb_build_object($p$,
  $p$or whimwren_private.storage_contract_ids_fold_v1(confirmation) is distinct from jsonb_build_object($p$, 3);
select pg_temp.b8c_patch($p$public.whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$if confirmation->>'contract'='clued.storage-owner-confirmation/4'$p$,
  $p$if regexp_replace(confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-owner-confirmation/4'$p$, 1);
select pg_temp.b8c_patch($p$public.whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$if confirmation->>'contract'='clued.storage-owner-confirmation/3'$p$,
  $p$if regexp_replace(confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-owner-confirmation/3'$p$, 1);
select pg_temp.b8c_patch($p$public.whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$if confirmation->>'contract' is distinct from 'clued.storage-owner-confirmation/1'$p$,
  $p$if regexp_replace(confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-owner-confirmation/1'$p$, 1);
select pg_temp.b8c_patch($p$public.whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$r (confirmation->>'contract' not in ('clued.storage-owner-confirmation/3'$p$,
  $p$r (regexp_replace(confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') not in ('clued.storage-owner-confirmation/3'$p$, 1);
select pg_temp.b8c_patch($p$public.whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$en confirmation->>'contract' in ('clued.storage-owner-confirmation/3'$p$,
  $p$en regexp_replace(confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') in ('clued.storage-owner-confirmation/3'$p$, 2);
select pg_temp.b8c_patch($p$public.whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$en confirmation->>'contract'='clued.storage-owner-confirmation/4'$p$,
  $p$en regexp_replace(confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-owner-confirmation/4'$p$, 1);
select pg_temp.b8c_patch($p$public.whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$if l.confirmation->>'contract' in ('clued.storage-owner-confirmation/3'$p$,
  $p$if regexp_replace(l.confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') in ('clued.storage-owner-confirmation/3'$p$, 1);
select pg_temp.b8c_patch($p$public.whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$if l.confirmation->>'contract'='clued.storage-owner-confirmation/4'$p$,
  $p$if regexp_replace(l.confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-owner-confirmation/4'$p$, 1);
select pg_temp.b8c_patch($p$public.whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  $p$en l.confirmation->>'contract'='clued.storage-owner-confirmation/2'$p$,
  $p$en regexp_replace(l.confirmation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-owner-confirmation/2'$p$, 2);
-- whimwren_storage_read_access_v1
select pg_temp.b8c_patch($p$public.whimwren_storage_read_access_v1(jsonb)$p$,
  $p$nd p_input->>'disclosure_version' is distinct from
      (case when 'read_content'=any(wanted) then content_disclosure$p$,
  $p$nd regexp_replace(p_input->>'disclosure_version','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from
      (case when 'read_content'=any(wanted) then content_disclosure$p$, 1);
-- whimwren_storage_write_access_v1
select pg_temp.b8c_patch($p$public.whimwren_storage_write_access_v1(jsonb)$p$,
  $p$if p_input->>'disclosure_version' is distinct from (case toggled when$p$,
  $p$if regexp_replace(p_input->>'disclosure_version','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from (case toggled when$p$, 1);
-- whimwren_private.ii_priv_storage_onboard_oauth_v1
select pg_temp.b8c_patch($p$whimwren_private.ii_priv_storage_onboard_oauth_v1(text,jsonb)$p$,
  $p$nd o.disclosure_version='clued.storage-onboard-disclosure/2'$p$,
  $p$nd regexp_replace(o.disclosure_version,'^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-onboard-disclosure/2'$p$, 1);
-- whimwren_private.ii_pub_clued_storage_cloud_worker_v1
select pg_temp.b8c_patch($p$whimwren_private.ii_pub_clued_storage_cloud_worker_v1(text,jsonb)$p$,
  $p$or p.cloud_runtime->>'contract' is distinct from 'clued.storage-cloud-runtime/1'$p$,
  $p$or regexp_replace(p.cloud_runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-cloud-runtime/1'$p$, 1);
-- whimwren_private.ii_pub_clued_storage_directory_probe_v1
select pg_temp.b8c_patch($p$whimwren_private.ii_pub_clued_storage_directory_probe_v1(text,jsonb)$p$,
  $p$or o->>'contract' is distinct from 'clued.storage-directory-observation/1'$p$,
  $p$or regexp_replace(o->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-directory-observation/1'$p$, 1);
-- whimwren_private.ii_pub_clued_storage_oauth_v1
select pg_temp.b8c_patch($p$whimwren_private.ii_pub_clued_storage_oauth_v1(text,jsonb)$p$,
  $p$nd p_input->'normal_use'->>'disclosure_version' is distinct from normal_disclosure$p$,
  $p$nd regexp_replace(p_input->'normal_use'->>'disclosure_version','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from normal_disclosure$p$, 1);
select pg_temp.b8c_patch($p$whimwren_private.ii_pub_clued_storage_oauth_v1(text,jsonb)$p$,
  $p$nd coalesce(p_input->'full_scope'->>'disclosure_version','') not in
      (full_disclosure,$p$,
  $p$nd regexp_replace(coalesce(p_input->'full_scope'->>'disclosure_version',''),'^whimwren\.(storage-|resource-center-)','clued.\1') not in
      (full_disclosure,$p$, 1);
select pg_temp.b8c_patch($p$whimwren_private.ii_pub_clued_storage_oauth_v1(text,jsonb)$p$,
  $p$r:=p_input->'full_scope'->>'disclosure_version'='clued.storage-master-disclosure/1'$p$,
  $p$r:=regexp_replace(p_input->'full_scope'->>'disclosure_version','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-master-disclosure/1'$p$, 1);
-- whimwren_private.ii_pub_clued_storage_refresh_worker_v1
select pg_temp.b8c_patch($p$whimwren_private.ii_pub_clued_storage_refresh_worker_v1(text,jsonb)$p$,
  $p$if p.cloud_runtime->>'contract' is distinct from 'clued.storage-cloud-runtime/1'$p$,
  $p$if regexp_replace(p.cloud_runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-cloud-runtime/1'$p$, 1);
select pg_temp.b8c_patch($p$whimwren_private.ii_pub_clued_storage_refresh_worker_v1(text,jsonb)$p$,
  $p$nd p.cloud_runtime->>'contract'='clued.storage-cloud-runtime/1'$p$,
  $p$nd regexp_replace(p.cloud_runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-cloud-runtime/1'$p$, 1);
-- whimwren_private.issuer_verified_identity_matches_v1
select pg_temp.b8c_patch($p$whimwren_private.issuer_verified_identity_matches_v1(jsonb,text)$p$,
  $p$se p_saved->>'contract'$p$,
  $p$se regexp_replace(p_saved->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')$p$, 1);
-- whimwren_private.storage_absent_before_legacy_create_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_absent_before_legacy_create_v1(text,jsonb)$p$,
  $p$or proof->>'contract' is distinct from 'clued.storage-create-absent/1'$p$,
  $p$or regexp_replace(proof->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-create-absent/1'$p$, 1);
-- whimwren_private.storage_client_source_parse_v2
select pg_temp.b8c_patch($p$whimwren_private.storage_client_source_parse_v2(text)$p$,
  $p$or s->>'contract' is distinct from 'clued.storage-client-source-snapshot/1'$p$,
  $p$or regexp_replace(s->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-client-source-snapshot/1'$p$, 1);
-- whimwren_private.storage_cloud_before_registration_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_cloud_before_registration_v1(text,jsonb)$p$,
  $p$or p.cloud_runtime->>'contract' is distinct from 'clued.storage-cloud-runtime/1'$p$,
  $p$or regexp_replace(p.cloud_runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-cloud-runtime/1'$p$, 1);
-- whimwren_private.storage_current_registration_observation_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_current_registration_observation_v1(jsonb,jsonb)$p$,
  $p$or p_observation->>'contract' is distinct from 'clued.storage-registration-observation/1'$p$,
  $p$or regexp_replace(p_observation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-registration-observation/1'$p$, 1);
-- whimwren_private.storage_delivery_issuer_compatible_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_delivery_issuer_compatible_v1(whimwren_private.storage_connections_v1,jsonb)$p$,
  $p$if saved->>'contract'='clued.storage-persisted-verification/2'$p$,
  $p$if regexp_replace(saved->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-persisted-verification/2'$p$, 1);
select pg_temp.b8c_patch($p$whimwren_private.storage_delivery_issuer_compatible_v1(whimwren_private.storage_connections_v1,jsonb)$p$,
  $p$if saved->>'contract' is distinct from 'clued.storage-persisted-verification/3'$p$,
  $p$if regexp_replace(saved->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-persisted-verification/3'$p$, 1);
-- whimwren_private.storage_envelope_valid_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_envelope_valid_v1(jsonb)$p$,
  $p$   e->>'contract'='clued.storage-credential/1'$p$,
  $p$   regexp_replace(e->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-credential/1'$p$, 1);
-- whimwren_private.storage_legacy_create_registration_observation_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_legacy_create_registration_observation_v1(jsonb,jsonb)$p$,
  $p$or p_observation->>'contract' is distinct from 'clued.storage-registration-observation/1'$p$,
  $p$or regexp_replace(p_observation->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-registration-observation/1'$p$, 1);
-- whimwren_private.storage_master_native_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_master_native_v1(jsonb)$p$,
  $p$or p_input->>'disclosure_version' is distinct from 'clued.storage-master-disclosure/1'$p$,
  $p$or regexp_replace(p_input->>'disclosure_version','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-master-disclosure/1'$p$, 1);
-- whimwren_private.storage_master_snapshot_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_master_snapshot_v1(uuid,uuid)$p$,
  $p$nd p.cloud_runtime->>'contract'='clued.storage-cloud-runtime/1'$p$,
  $p$nd regexp_replace(p.cloud_runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-cloud-runtime/1'$p$, 1);
-- whimwren_private.storage_normal_use_write_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_normal_use_write_v1(uuid,uuid,uuid,uuid,boolean,text,whimwren_audit_receipts,text,text)$p$,
  $p$nd p_disclosure is distinct from 'clued.storage-normal-use-disclosure/1'$p$,
  $p$nd regexp_replace(p_disclosure,'^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-normal-use-disclosure/1'$p$, 1);
-- whimwren_private.storage_onboard_activate_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_onboard_activate_v1(uuid,whimwren_private.storage_onboard_attempts_v1,whimwren_private.storage_oauth_apps_v1,jsonb)$p$,
  $p$if o.disclosure_version='clued.storage-onboard-disclosure/2'$p$,
  $p$if regexp_replace(o.disclosure_version,'^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-onboard-disclosure/2'$p$, 2);
select pg_temp.b8c_patch($p$whimwren_private.storage_onboard_activate_v1(uuid,whimwren_private.storage_onboard_attempts_v1,whimwren_private.storage_oauth_apps_v1,jsonb)$p$,
  $p$nd o.disclosure_version='clued.storage-onboard-disclosure/2'$p$,
  $p$nd regexp_replace(o.disclosure_version,'^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-onboard-disclosure/2'$p$, 1);
-- whimwren_private.storage_onboard_view_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_onboard_view_v1(whimwren_private.storage_onboard_attempts_v1)$p$,
  $p$nd o.disclosure_version='clued.storage-onboard-disclosure/2'$p$,
  $p$nd regexp_replace(o.disclosure_version,'^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-onboard-disclosure/2'$p$, 1);
-- whimwren_private.storage_policy_evaluate_v2
select pg_temp.b8c_patch($p$whimwren_private.storage_policy_evaluate_v2(text,uuid,text,uuid)$p$,
  $p$or p.cloud_runtime->>'contract' is distinct from 'clued.storage-cloud-runtime/1'$p$,
  $p$or regexp_replace(p.cloud_runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-cloud-runtime/1'$p$, 1);
-- whimwren_private.storage_policy_transition_admin_v2
select pg_temp.b8c_patch($p$whimwren_private.storage_policy_transition_admin_v2(jsonb)$p$,
  $p$or doc->>'contract' is distinct from 'clued.storage-policy-transition/2'$p$,
  $p$or regexp_replace(doc->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-policy-transition/2'$p$, 1);
select pg_temp.b8c_patch($p$whimwren_private.storage_policy_transition_admin_v2(jsonb)$p$,
  $p$or doc->>'disclosure_version' is distinct from 'clued.storage-account-consent/2'$p$,
  $p$or regexp_replace(doc->>'disclosure_version','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-account-consent/2'$p$, 1);
-- whimwren_private.storage_read_evaluate_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_read_evaluate_v1(text,uuid,text)$p$,
  $p$or p.cloud_runtime->>'contract' is distinct from 'clued.storage-cloud-runtime/1'$p$,
  $p$or regexp_replace(p.cloud_runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-cloud-runtime/1'$p$, 1);
-- whimwren_private.storage_registration_program_authority_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_registration_program_authority_v1(text,uuid,uuid,uuid)$p$,
  $p$or policy.scope_contract is distinct from 'clued.storage-account-scope/3'$p$,
  $p$or regexp_replace(policy.scope_contract,'^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-account-scope/3'$p$, 1);
select pg_temp.b8c_patch($p$whimwren_private.storage_registration_program_authority_v1(text,uuid,uuid,uuid)$p$,
  $p$or runtime->>'contract' is distinct from 'clued.storage-cloud-runtime/1'$p$,
  $p$or regexp_replace(runtime->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-cloud-runtime/1'$p$, 1);
-- whimwren_private.storage_semantic_observation_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_semantic_observation_v1(uuid,uuid,jsonb)$p$,
  $p$or o->>'contract' is distinct from 'clued.storage-semantic-observation/1'$p$,
  $p$or regexp_replace(o->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-semantic-observation/1'$p$, 1);
-- whimwren_private.storage_semantic_record_attempt_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_semantic_record_attempt_v1(uuid,uuid,jsonb,jsonb)$p$,
  $p$or proof->>'contract' is distinct from 'clued.storage-semantic-attempt/1'$p$,
  $p$or regexp_replace(proof->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1') is distinct from 'clued.storage-semantic-attempt/1'$p$, 1);
-- whimwren_private.storage_subtree_move_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_subtree_move_v1(whimwren_private.resource_center_profiles_v1,whimwren_private.resource_center_artifacts_v1,jsonb,uuid,uuid)$p$,
  $p$nd m.verified_result_v2->'proof'->>'contract'='clued.storage-directory-move-verified/1'$p$,
  $p$nd regexp_replace(m.verified_result_v2->'proof'->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-directory-move-verified/1'$p$, 1);
-- whimwren_private.task_goal_delivery_file_v1
select pg_temp.b8c_patch($p$whimwren_private.task_goal_delivery_file_v1(uuid,text,uuid,jsonb,jsonb,text,boolean)$p$,
  $p$or coalesce(proof->>'contract','') not in ('clued.storage-create-verified/2'$p$,
  $p$or regexp_replace(coalesce(proof->>'contract',''),'^whimwren\.(storage-|resource-center-)','clued.\1') not in ('clued.storage-create-verified/2'$p$, 1);
select pg_temp.b8c_patch($p$whimwren_private.task_goal_delivery_file_v1(uuid,text,uuid,jsonb,jsonb,text,boolean)$p$,
  $p$if proof->>'contract'='clued.storage-replace-verified/1'$p$,
  $p$if regexp_replace(proof->>'contract','^whimwren\.(storage-|resource-center-)','clued.\1')='clued.storage-replace-verified/1'$p$, 1);
-- whimwren_private.storage_conflict_verified_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_conflict_verified_v1(text,jsonb)$p$,
  $p$if m.provider_attempt is distinct from attempt_expected$p$,
  $p$if whimwren_private.storage_contract_ids_fold_v1(m.provider_attempt) is distinct from attempt_expected$p$, 1);
select pg_temp.b8c_patch($p$whimwren_private.storage_conflict_verified_v1(text,jsonb)$p$,
  $p$if proof is distinct from expected$p$,
  $p$if whimwren_private.storage_contract_ids_fold_v1(proof) is distinct from expected$p$, 1);
-- whimwren_private.storage_verified_before_conflict_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_verified_before_conflict_v1(text,jsonb)$p$,
  $p$if m.provider_attempt is distinct from attempt_expected$p$,
  $p$if whimwren_private.storage_contract_ids_fold_v1(m.provider_attempt) is distinct from attempt_expected$p$, 1);
select pg_temp.b8c_patch($p$whimwren_private.storage_verified_before_conflict_v1(text,jsonb)$p$,
  $p$if proof is distinct from expected$p$,
  $p$if whimwren_private.storage_contract_ids_fold_v1(proof) is distinct from expected$p$, 1);
-- whimwren_private.storage_job_provider_attempt_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_job_provider_attempt_v1(uuid,uuid,text,jsonb)$p$,
  $p$if p_attempt is distinct from expected$p$,
  $p$if whimwren_private.storage_contract_ids_fold_v1(p_attempt) is distinct from expected$p$, 1);
-- whimwren_private.storage_job_provider_attempt_v2
select pg_temp.b8c_patch($p$whimwren_private.storage_job_provider_attempt_v2(uuid,uuid,text,jsonb)$p$,
  $p$if p_attempt is distinct from expected$p$,
  $p$if whimwren_private.storage_contract_ids_fold_v1(p_attempt) is distinct from expected$p$, 1);
-- whimwren_private.storage_legacy_create_registration_plan_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_legacy_create_registration_plan_v1(text,uuid,uuid)$p$,
  $p$or m.provider_attempt is distinct from expected$p$,
  $p$or whimwren_private.storage_contract_ids_fold_v1(m.provider_attempt) is distinct from expected$p$, 1);
select pg_temp.b8c_patch($p$whimwren_private.storage_legacy_create_registration_plan_v1(text,uuid,uuid)$p$,
  $p$or descriptor->'attempt' is distinct from expected$p$,
  $p$or whimwren_private.storage_contract_ids_fold_v1(descriptor->'attempt') is distinct from expected$p$, 1);
-- whimwren_private.storage_legacy_create_absent_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_legacy_create_absent_v1(text,jsonb)$p$,
  $p$or i->'proof' is distinct from jsonb_build_object($p$,
  $p$or whimwren_private.storage_contract_ids_fold_v1(i->'proof') is distinct from jsonb_build_object($p$, 1);
-- whimwren_private.storage_semantic_settle_v1
select pg_temp.b8c_patch($p$whimwren_private.storage_semantic_settle_v1(text,jsonb)$p$,
  $p$if i->'absence_proof' is distinct from jsonb_build_object($p$,
  $p$if whimwren_private.storage_contract_ids_fold_v1(i->'absence_proof') is distinct from jsonb_build_object($p$, 1);

notify pgrst, 'reload schema';
