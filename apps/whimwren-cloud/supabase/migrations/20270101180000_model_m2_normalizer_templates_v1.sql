-- M2 template shapes for the actor-free private normalizer (Owner-approved fix).
--
-- Production rejected both M2 qualification issuance calls with only
-- M2_ISSUE_DATABASE_TRANSACTION_REJECTED; reproduced locally on a fresh
-- isolated database (tests/model-m2-qualification-issue-db-repro.test.mjs):
-- the issuer raises ACTOR_FREE_DOMAIN_TEMPLATE_SHAPE_REQUIRED (42501) from
-- whimwren_private.model_domain_normalize_row_successor, whose template shape
-- CASE and principal-injection chain only know the three DatasetSplit
-- templates, while the M2 issuer (20270101040000) writes three artifacts with
-- different type_fields key sets:
--   state model_m2_experiment_authorization_profile ->
--     ['identity_binding','model_m2_experiment_authorization_profile','state_kind']
--   state model_m2_domain_authority_receipt ->
--     ['identity_binding','model_m2_domain_authority_receipt','state_kind']
--   decision model_m2_data_permission ->
--     ['identity_binding','model_m2_data_permission','rationale']
--
-- This patch extends both chains with the three M2 templates (the decision is
-- disambiguated by which document key is present), keeps every DatasetSplit
-- template and injection branch unchanged, and is an anchor-based patch of the
-- live definition with occurrence assertions, as 20261225120000 and
-- 20270101170000 do. The old definition is saved in
-- whimwren_private.b8_fn14_backup_v1 (kind m2_template_function) first.
set local lock_timeout = '5s';
set local search_path = public, extensions;

create or replace function pg_temp.m2_norm_patch(sig text, anchor text, replacement text, hits integer default 1) returns void
language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure);
begin
  if strpos(body, anchor) = 0 and (replacement = '' or strpos(body, replacement) > 0) then return; end if;
  if (length(body) - length(replace(body, anchor, ''))) <> length(anchor) * hits then
    raise exception 'whimwren_m2_norm_anchor_mismatch: % / %', sig, left(anchor, 80);
  end if;
  execute replace(body, anchor, replacement);
end $fn$;

do $do$
declare
  sig constant text:='whimwren_private.model_domain_normalize_row_successor(public.whimwren_agent_bindings,public.whimwren_memories)';
  body text;
begin
  if to_regnamespace('whim' || 'wren_private') is null then return; end if;

  insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
  values ('m2_template_function', sig, jsonb_build_object('definition', pg_get_functiondef(sig::regprocedure)))
  on conflict do nothing;

  -- 1. Template shape CASE: accept the three M2 key sets next to the DatasetSplit ones.
  perform pg_temp.m2_norm_patch(sig,
    $p$(case when p_record.record_type='decision' then array['domain_permission','identity_binding','rationale']::text[]
             when fields->>'state_kind'='model_dataset_split_domain_producer' then array['domain_producer','identity_binding','state_kind']::text[]
             else array['domain_recognition','identity_binding','owner_source_bindings','state_kind']::text[] end)$p$,
    $p$(case when p_record.record_type='decision' and fields ? 'model_m2_data_permission' then array['identity_binding','model_m2_data_permission','rationale']::text[]
             when p_record.record_type='decision' then array['domain_permission','identity_binding','rationale']::text[]
             when fields->>'state_kind'='model_dataset_split_domain_producer' then array['domain_producer','identity_binding','state_kind']::text[]
             when fields->>'state_kind'='model_m2_experiment_authorization_profile' then array['identity_binding','model_m2_experiment_authorization_profile','state_kind']::text[]
             when fields->>'state_kind'='model_m2_domain_authority_receipt' then array['identity_binding','model_m2_domain_authority_receipt','state_kind']::text[]
             else array['domain_recognition','identity_binding','owner_source_bindings','state_kind']::text[] end)$p$);

  -- 2. Principal injection: M2 counterparts of the fixed-model-kind branches.
  perform pg_temp.m2_norm_patch(sig,
    $p$   else raise exception 'PRIVATE_IDENTITY_FIXED_MODEL_KIND_REQUIRED' using errcode='42501'; end if;$p$,
    $p$   elsif p_record.record_type='decision' and p_record.authority='observed' and fields ? 'model_m2_data_permission'
      and jsonb_typeof(fields->'model_m2_data_permission')='object' then
      if fields->'model_m2_data_permission' ? 'principal' then raise exception 'PRIVATE_IDENTITY_MUST_NOT_BE_PERSISTED' using errcode='42501'; end if;
      fields:=jsonb_set(fields,'{model_m2_data_permission,principal}',principal,true);
   elsif p_record.record_type='state' and p_record.authority='user_explicit' and fields->>'state_kind'='model_m2_experiment_authorization_profile'
      and jsonb_typeof(fields->'model_m2_experiment_authorization_profile')='object' then
      if fields->'model_m2_experiment_authorization_profile' ? 'principal' then raise exception 'PRIVATE_IDENTITY_MUST_NOT_BE_PERSISTED' using errcode='42501'; end if;
      fields:=jsonb_set(fields,'{model_m2_experiment_authorization_profile,principal}',principal,true);
   elsif p_record.record_type='state' and p_record.authority='user_explicit' and fields->>'state_kind'='model_m2_domain_authority_receipt'
      and jsonb_typeof(fields->'model_m2_domain_authority_receipt')='object' then
      if fields->'model_m2_domain_authority_receipt' ? 'principal' then raise exception 'PRIVATE_IDENTITY_MUST_NOT_BE_PERSISTED' using errcode='42501'; end if;
      fields:=jsonb_set(fields,'{model_m2_domain_authority_receipt,principal}',principal,true);
    else raise exception 'PRIVATE_IDENTITY_FIXED_MODEL_KIND_REQUIRED' using errcode='42501'; end if;$p$);

  -- Postconditions: the M2 templates and injections are in place and every
  -- DatasetSplit template and injection is unchanged.
  body := pg_get_functiondef(sig::regprocedure);
  if strpos(body, $$array['identity_binding','model_m2_data_permission','rationale']::text[]$$) = 0
    or strpos(body, $$array['identity_binding','model_m2_experiment_authorization_profile','state_kind']::text[]$$) = 0
    or strpos(body, $$array['identity_binding','model_m2_domain_authority_receipt','state_kind']::text[]$$) = 0
    or strpos(body, $$'{model_m2_data_permission,principal}'$$) = 0
    or strpos(body, $$'{model_m2_experiment_authorization_profile,principal}'$$) = 0
    or strpos(body, $$'{model_m2_domain_authority_receipt,principal}'$$) = 0 then
    raise exception 'whimwren_m2_norm_postcondition_missing';
  end if;
  if strpos(body, $$array['domain_permission','identity_binding','rationale']::text[]$$) = 0
    or strpos(body, $$array['domain_producer','identity_binding','state_kind']::text[]$$) = 0
    or strpos(body, $$array['domain_recognition','identity_binding','owner_source_bindings','state_kind']::text[]$$) = 0
    or strpos(body, $$'{domain_permission,principal}'$$) = 0
    or strpos(body, $$'{domain_producer,principal}'$$) = 0
    or strpos(body, $$'{domain_recognition,producer}'$$) = 0 then
    raise exception 'whimwren_m2_norm_dataset_split_regression';
  end if;
end $do$;

notify pgrst, 'reload schema';
