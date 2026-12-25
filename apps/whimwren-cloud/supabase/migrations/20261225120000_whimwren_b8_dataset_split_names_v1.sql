-- Whimwren rename B8, DatasetSplit model-domain bootstrap names (Clued -> Whimwren).
--
-- The DatasetSplit bootstrap has never run: its three target records (36f0b1f1 producer, adfb0f98 permission,
-- 1f443b83 recognition) do not exist. Before it ever runs, the records it creates carry only new names, and the pinned
-- plan moves from DatasetSplitBootstrapPlan.fc83a4a1.json to DatasetSplitBootstrapPlan.db8c6063.json (the same bytes
-- except schema and subject.definition_id):
--   definition_id   clued.model-program.DatasetSplit                       -> whimwren.model-program.DatasetSplit
--   contract_id     clued.model-program.DatasetSplitDomainRecognition      -> whimwren.model-program.DatasetSplitDomainRecognition
--   plan schema     clued.model-dataset-split-bootstrap-exact/1             -> whimwren.model-dataset-split-bootstrap-exact/1
--   producer        service clued-cloud/supabase                            -> whimwren-cloud/supabase
-- Every hash stays as it was (definition f51cefe8, instance schema 062860af, contract d8599ca8, registry b89bb15a,
-- Owner anchors b58db4fe / 74fb3243): they hash frozen history files.
--
-- The two Owner anchor records b8c1d482 (adoption) and 46b0ff1c (final recognizer) are history and are not touched;
-- 46b0ff1c's type_fields.model_final_recognizer keeps subject.definition_id = clued.model-program.DatasetSplit. Each
-- compare against it (bootstrap commit, readiness, successor verify) first translates that one value to its new name
-- with whimwren_private.storage_contract_id_v1, which now also covers the clued.model-program.*,
-- clued.model-dataset-split-* and clued.model-domain-* families (storage / resource-center ids translate as before).
-- A missing or non-string value translates to null, so the compare fails closed.
--
-- The plan's pinned resource names the merge commit of the PR that adds db8c6063.json. __B7_MERGE_SHA__ stands for
-- it until that commit exists, here and in worker/model-domain-bootstrap-source.mjs; while it stands, the commit RPC
-- refuses every input (its resource pattern wants 40 hex digits), so this file must not go live before it is replaced.
--
-- Bodies are patched in place: each anchor must occur exactly the given number of times, or the file stops; a body
-- that already holds the replacement is skipped, so the file can run again. Nothing else changes and no table row is
-- written except the saved definitions: the old definitions of every replaced function (with their md5) go to
-- whimwren_private.b8_fn14_backup_v1 (kind b8dsplit_function, old_value->>'definition') first. To go back, execute
-- those saved definitions (a rollback script that does this and checks the md5 values is kept beside the rename plan).
set local lock_timeout = '5s';
set local search_path = public, extensions;

insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
select 'b8dsplit_function', p.oid::regprocedure::text, jsonb_build_object('definition', pg_get_functiondef(p.oid), 'md5', md5(pg_get_functiondef(p.oid)))
from pg_catalog.pg_proc p
where p.oid in ('public.whimwren_model_dataset_split_bootstrap_commit_candidate(text,jsonb)'::regprocedure,
  'public.whimwren_model_dataset_split_bootstrap_readiness_candidate(text,jsonb)'::regprocedure,
  'public.whimwren_model_dataset_split_verify_successor_candidate(text,jsonb)'::regprocedure,
  'public.whimwren_model_dataset_split_verify_candidate(text,jsonb)'::regprocedure,
  'whimwren_private.dataset_split_grant_correction_context_v1(uuid,uuid)'::regprocedure,
  'whimwren_private.model_domain_bootstrap_exact_plan_candidate()'::regprocedure,
  'whimwren_private.model_domain_bootstrap_recognizer_constant_candidate()'::regprocedure,
  'whimwren_private.model_domain_source_candidate(public.whimwren_agent_bindings,jsonb)'::regprocedure,
  'whimwren_private.model_domain_source_successor(public.whimwren_agent_bindings,jsonb)'::regprocedure,
  'whimwren_private.model_domain_normalize_row_successor(public.whimwren_agent_bindings,public.whimwren_memories)'::regprocedure,
  'whimwren_private.storage_contract_id_v1(text)'::regprocedure,
  'whimwren_private.storage_contract_id_legacy_v1(text)'::regprocedure)
on conflict do nothing;

-- The one translation pair, widened to the model-domain families.
create or replace function whimwren_private.storage_contract_id_v1(v text)
 returns text language sql immutable parallel safe strict set search_path to '' as $function$
  select case when v ~ '^clued\.(storage-|resource-center-|model-program\.|model-dataset-split-|model-domain-)' then 'whimwren.' || substr(v, 7) else v end
$function$;
create or replace function whimwren_private.storage_contract_id_legacy_v1(v text)
 returns text language sql immutable parallel safe strict set search_path to '' as $function$
  select case when v ~ '^whimwren\.(storage-|resource-center-|model-program\.|model-dataset-split-|model-domain-)' then 'clued.' || substr(v, 10) else v end
$function$;

create or replace function pg_temp.b8dsplit_patch(sig text, anchor text, replacement text, times integer) returns void
language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure);
begin
  if (length(body) - length(replace(body, replacement, ''))) = length(replacement) * times
     and position(anchor in body) = 0 then return; end if;
  if (length(body) - length(replace(body, anchor, ''))) <> length(anchor) * times then
    raise exception 'whimwren_b8dsplit_anchor_mismatch: % / %', sig, left(anchor, 80);
  end if;
  execute replace(body, anchor, replacement);
end $fn$;

-- installed plan: the db8c6063 bytes and resource (the only change from fc83a4a1: schema and subject.definition_id)
select pg_temp.b8dsplit_patch($p$whimwren_private.model_domain_bootstrap_exact_plan_candidate()$p$,
  $p$$PLANJSON${"source_resource":"repo:tdoljyj/cross-memory-system/8a975c42ddba3ee7a80fe54a4223b7f590014b67/development/contracts/model-program/stage-admission/DatasetSplitBootstrapPlan.fc83a4a1.json","source_sha256":"fc83a4a1f69de07d6de9dea5e879f1498b1b8f288ba3f9b8fba11d979de110ea","raw_utf8":"{\n  \"schema\": \"clued.model-dataset-split-bootstrap-exact/1\",\n  \"canonical_scope\": \"project:0597aa60-9b98-4da6-a4ab-63d7705b632f\",\n  \"task_id\": \"1502fd80-8ff8-4adc-b4f5-da6d462f4f8a\",\n  \"contract_sha256\": \"d8599ca8148f63a7893133ad3b13426edab25f3f48bc5291b1fb7c038a04754f\",\n  \"authority_registry_sha256\": \"b89bb15a047cd59390428e86d33e8e2fc59d3a83954c68c2393d0e5b3dc4f3cc\",\n  \"max_uses\": 1,\n  \"max_window_seconds\": 3600,\n  \"subject\": {\n    \"definition_id\": \"clued.model-program.DatasetSplit\",\n    \"version\": \"v0.1\",\n    \"definition_sha256\": \"f51cefe8eccd0faa75b45e78380e5b389ed266ca4034b511a85f51771f2d4f77\",\n    \"instance_schema_sha256\": \"062860afd3dc16fa9ee1de27582439701a67b7c5976ad45981a7cca3e515468f\"\n  },\n  \"mutation_roles\": [\n    {\n      \"role\": \"producer\",\n      \"operation\": \"create\",\n      \"record_type\": \"state\",\n      \"authority\": \"user_explicit\",\n      \"identity_not_persisted\": true\n    },\n    {\n      \"role\": \"permission\",\n      \"operation\": \"create\",\n      \"record_type\": \"decision\",\n      \"authority\": \"user_explicit\",\n      \"identity_not_persisted\": true\n    },\n    {\n      \"role\": \"recognition\",\n      \"operation\": \"create\",\n      \"record_type\": \"state\",\n      \"authority\": \"observed\",\n      \"identity_not_persisted\": true\n    }\n  ],\n  \"targets\": {\n    \"producer_record_id\": \"36f0b1f1-3352-4a0a-abab-011b39164143\",\n    \"permission_record_id\": \"adfb0f98-c415-42a5-944c-c5fc91af0fc6\",\n    \"recognition_record_id\": \"1f443b83-e612-4bec-84ea-b5f2e0e22eb5\"\n  },\n  \"owner_anchor_refs\": {\n    \"owner_adoption_server_ref\": {\n      \"id\": \"b8c1d482-9eb4-4bc5-8dd1-372b0d55174e\",\n      \"version\": 1,\n      \"content_hash\": \"b58db4fe2cc81c123f078aeff789fcc9fe971902321ffd36a9e3ebaa1af477eb\"\n    },\n    \"final_recognizer_server_ref\": {\n      \"id\": \"46b0ff1c-f608-4ff9-89b9-dc90a61ce70f\",\n      \"version\": 1,\n      \"content_hash\": \"74fb324321a23eaa4dbc7194b9ec9964a9e1d59d1ef12e6c6f3c7dfce6b91329\"\n    }\n  },\n  \"idempotency_key\": \"model-bootstrap-1b397478-b792-4d73-864b-cee9af714052\"\n}\n"}$PLANJSON$$p$,
  $p$$PLANJSON${"source_resource":"repo:tdoljyj/cross-memory-system/__B7_MERGE_SHA__/development/contracts/model-program/stage-admission/DatasetSplitBootstrapPlan.db8c6063.json","source_sha256":"db8c60635625ffaec8a5ce2d4ba3a036d0338348e52288e50c7319efc82c924f","raw_utf8":"{\n  \"schema\": \"whimwren.model-dataset-split-bootstrap-exact/1\",\n  \"canonical_scope\": \"project:0597aa60-9b98-4da6-a4ab-63d7705b632f\",\n  \"task_id\": \"1502fd80-8ff8-4adc-b4f5-da6d462f4f8a\",\n  \"contract_sha256\": \"d8599ca8148f63a7893133ad3b13426edab25f3f48bc5291b1fb7c038a04754f\",\n  \"authority_registry_sha256\": \"b89bb15a047cd59390428e86d33e8e2fc59d3a83954c68c2393d0e5b3dc4f3cc\",\n  \"max_uses\": 1,\n  \"max_window_seconds\": 3600,\n  \"subject\": {\n    \"definition_id\": \"whimwren.model-program.DatasetSplit\",\n    \"version\": \"v0.1\",\n    \"definition_sha256\": \"f51cefe8eccd0faa75b45e78380e5b389ed266ca4034b511a85f51771f2d4f77\",\n    \"instance_schema_sha256\": \"062860afd3dc16fa9ee1de27582439701a67b7c5976ad45981a7cca3e515468f\"\n  },\n  \"mutation_roles\": [\n    {\n      \"role\": \"producer\",\n      \"operation\": \"create\",\n      \"record_type\": \"state\",\n      \"authority\": \"user_explicit\",\n      \"identity_not_persisted\": true\n    },\n    {\n      \"role\": \"permission\",\n      \"operation\": \"create\",\n      \"record_type\": \"decision\",\n      \"authority\": \"user_explicit\",\n      \"identity_not_persisted\": true\n    },\n    {\n      \"role\": \"recognition\",\n      \"operation\": \"create\",\n      \"record_type\": \"state\",\n      \"authority\": \"observed\",\n      \"identity_not_persisted\": true\n    }\n  ],\n  \"targets\": {\n    \"producer_record_id\": \"36f0b1f1-3352-4a0a-abab-011b39164143\",\n    \"permission_record_id\": \"adfb0f98-c415-42a5-944c-c5fc91af0fc6\",\n    \"recognition_record_id\": \"1f443b83-e612-4bec-84ea-b5f2e0e22eb5\"\n  },\n  \"owner_anchor_refs\": {\n    \"owner_adoption_server_ref\": {\n      \"id\": \"b8c1d482-9eb4-4bc5-8dd1-372b0d55174e\",\n      \"version\": 1,\n      \"content_hash\": \"b58db4fe2cc81c123f078aeff789fcc9fe971902321ffd36a9e3ebaa1af477eb\"\n    },\n    \"final_recognizer_server_ref\": {\n      \"id\": \"46b0ff1c-f608-4ff9-89b9-dc90a61ce70f\",\n      \"version\": 1,\n      \"content_hash\": \"74fb324321a23eaa4dbc7194b9ec9964a9e1d59d1ef12e6c6f3c7dfce6b91329\"\n    }\n  },\n  \"idempotency_key\": \"model-bootstrap-1b397478-b792-4d73-864b-cee9af714052\"\n}\n"}$PLANJSON$$p$, 1);
-- bootstrap commit: subject written and compared
select pg_temp.b8dsplit_patch($p$public.whimwren_model_dataset_split_bootstrap_commit_candidate(text,jsonb)$p$,
  $p$"definition_id":"clued.model-program.DatasetSplit"$p$,
  $p$"definition_id":"whimwren.model-program.DatasetSplit"$p$, 1);
-- bootstrap commit: pinned plan resource and sha256
select pg_temp.b8dsplit_patch($p$public.whimwren_model_dataset_split_bootstrap_commit_candidate(text,jsonb)$p$,
  $p$'repo:tdoljyj/cross-memory-system/8a975c42ddba3ee7a80fe54a4223b7f590014b67/development/contracts/model-program/stage-admission/DatasetSplitBootstrapPlan.fc83a4a1.json'$p$,
  $p$'repo:tdoljyj/cross-memory-system/__B7_MERGE_SHA__/development/contracts/model-program/stage-admission/DatasetSplitBootstrapPlan.db8c6063.json'$p$, 1);
select pg_temp.b8dsplit_patch($p$public.whimwren_model_dataset_split_bootstrap_commit_candidate(text,jsonb)$p$,
  $p$'fc83a4a1f69de07d6de9dea5e879f1498b1b8f288ba3f9b8fba11d979de110ea'$p$,
  $p$'db8c60635625ffaec8a5ce2d4ba3a036d0338348e52288e50c7319efc82c924f'$p$, 1);
-- bootstrap commit: plan schema (an old-schema plan is refused)
select pg_temp.b8dsplit_patch($p$public.whimwren_model_dataset_split_bootstrap_commit_candidate(text,jsonb)$p$,
  $p$plan->>'schema' is distinct from 'clued.model-dataset-split-bootstrap-exact/1'$p$,
  $p$plan->>'schema' is distinct from 'whimwren.model-dataset-split-bootstrap-exact/1'$p$, 1);
-- bootstrap commit: Owner anchor 46b0ff1c keeps its old name; its value is translated before the compare
select pg_temp.b8dsplit_patch($p$public.whimwren_model_dataset_split_bootstrap_commit_candidate(text,jsonb)$p$,
  $p$designation.type_fields->'model_final_recognizer' is distinct from recognizer_fields$p$,
  $p$jsonb_set(designation.type_fields->'model_final_recognizer','{subject,definition_id}',to_jsonb(whimwren_private.storage_contract_id_v1(designation.type_fields->'model_final_recognizer'->'subject'->>'definition_id')),false) is distinct from recognizer_fields$p$, 1);
-- bootstrap commit: producer service written into the producer and recognition records
select pg_temp.b8dsplit_patch($p$public.whimwren_model_dataset_split_bootstrap_commit_candidate(text,jsonb)$p$,
  $p$'service','clued-cloud/supabase'$p$,
  $p$'service','whimwren-cloud/supabase'$p$, 2);
-- bootstrap commit: contract id written into the recognition record
select pg_temp.b8dsplit_patch($p$public.whimwren_model_dataset_split_bootstrap_commit_candidate(text,jsonb)$p$,
  $p$'contract_id','clued.model-program.DatasetSplitDomainRecognition'$p$,
  $p$'contract_id','whimwren.model-program.DatasetSplitDomainRecognition'$p$, 1);
-- readiness: pinned plan resource and sha256
select pg_temp.b8dsplit_patch($p$public.whimwren_model_dataset_split_bootstrap_readiness_candidate(text,jsonb)$p$,
  $p$'repo:tdoljyj/cross-memory-system/8a975c42ddba3ee7a80fe54a4223b7f590014b67/development/contracts/model-program/stage-admission/DatasetSplitBootstrapPlan.fc83a4a1.json'$p$,
  $p$'repo:tdoljyj/cross-memory-system/__B7_MERGE_SHA__/development/contracts/model-program/stage-admission/DatasetSplitBootstrapPlan.db8c6063.json'$p$, 1);
select pg_temp.b8dsplit_patch($p$public.whimwren_model_dataset_split_bootstrap_readiness_candidate(text,jsonb)$p$,
  $p$'fc83a4a1f69de07d6de9dea5e879f1498b1b8f288ba3f9b8fba11d979de110ea'$p$,
  $p$'db8c60635625ffaec8a5ce2d4ba3a036d0338348e52288e50c7319efc82c924f'$p$, 1);
-- readiness: anchor 46b0ff1c translated before the compare
select pg_temp.b8dsplit_patch($p$public.whimwren_model_dataset_split_bootstrap_readiness_candidate(text,jsonb)$p$,
  $p$designation.type_fields->'model_final_recognizer' is distinct from whimwren_private.model_domain_bootstrap_recognizer_constant_candidate()$p$,
  $p$jsonb_set(designation.type_fields->'model_final_recognizer','{subject,definition_id}',to_jsonb(whimwren_private.storage_contract_id_v1(designation.type_fields->'model_final_recognizer'->'subject'->>'definition_id')),false) is distinct from whimwren_private.model_domain_bootstrap_recognizer_constant_candidate()$p$, 1);
-- successor verify: producer service and contract id of the new records
select pg_temp.b8dsplit_patch($p$public.whimwren_model_dataset_split_verify_successor_candidate(text,jsonb)$p$,
  $p$'service','clued-cloud/supabase'$p$,
  $p$'service','whimwren-cloud/supabase'$p$, 2);
select pg_temp.b8dsplit_patch($p$public.whimwren_model_dataset_split_verify_successor_candidate(text,jsonb)$p$,
  $p$g->>'contract_id' is distinct from 'clued.model-program.DatasetSplitDomainRecognition'$p$,
  $p$g->>'contract_id' is distinct from 'whimwren.model-program.DatasetSplitDomainRecognition'$p$, 1);
-- successor verify: anchor 46b0ff1c translated before the compare with the (new-name) designation constant
select pg_temp.b8dsplit_patch($p$public.whimwren_model_dataset_split_verify_successor_candidate(text,jsonb)$p$,
  $p$first->'private_rows'->'recognizer'->'type_fields'->'model_final_recognizer' is distinct from $DESIGNATION$$p$,
  $p$jsonb_set((first->'private_rows'->'recognizer'->'type_fields'->'model_final_recognizer'),'{subject,definition_id}',to_jsonb(whimwren_private.storage_contract_id_v1((first->'private_rows'->'recognizer'->'type_fields'->'model_final_recognizer')->'subject'->>'definition_id')),false) is distinct from $DESIGNATION$$p$, 1);
select pg_temp.b8dsplit_patch($p$public.whimwren_model_dataset_split_verify_successor_candidate(text,jsonb)$p$,
  $p$"definition_id":"clued.model-program.DatasetSplit"$p$,
  $p$"definition_id":"whimwren.model-program.DatasetSplit"$p$, 1);
-- first verify candidate: producer service of the new records
select pg_temp.b8dsplit_patch($p$public.whimwren_model_dataset_split_verify_candidate(text,jsonb)$p$,
  $p$'service','clued-cloud/supabase'$p$,
  $p$'service','whimwren-cloud/supabase'$p$, 2);
-- grant correction: pinned plan sha256
select pg_temp.b8dsplit_patch($p$whimwren_private.dataset_split_grant_correction_context_v1(uuid,uuid)$p$,
  $p$'fc83a4a1f69de07d6de9dea5e879f1498b1b8f288ba3f9b8fba11d979de110ea'$p$,
  $p$'db8c60635625ffaec8a5ce2d4ba3a036d0338348e52288e50c7319efc82c924f'$p$, 1);
-- recognizer constant (compared to anchor 46b0ff1c through the translation)
select pg_temp.b8dsplit_patch($p$whimwren_private.model_domain_bootstrap_recognizer_constant_candidate()$p$,
  $p$"definition_id":"clued.model-program.DatasetSplit"$p$,
  $p$"definition_id":"whimwren.model-program.DatasetSplit"$p$, 1);
-- first source: subject
select pg_temp.b8dsplit_patch($p$whimwren_private.model_domain_source_candidate(public.whimwren_agent_bindings,jsonb)$p$,
  $p$"definition_id":"clued.model-program.DatasetSplit"$p$,
  $p$"definition_id":"whimwren.model-program.DatasetSplit"$p$, 1);
select pg_temp.b8dsplit_patch($p$whimwren_private.model_domain_source_candidate(public.whimwren_agent_bindings,jsonb)$p$,
  $p$'model-subject:clued.model-program.DatasetSplit/$p$,
  $p$'model-subject:whimwren.model-program.DatasetSplit/$p$, 1);
-- successor source: subject
select pg_temp.b8dsplit_patch($p$whimwren_private.model_domain_source_successor(public.whimwren_agent_bindings,jsonb)$p$,
  $p$"definition_id":"clued.model-program.DatasetSplit"$p$,
  $p$"definition_id":"whimwren.model-program.DatasetSplit"$p$, 1);
-- private normalization: producer service of the new recognition record
select pg_temp.b8dsplit_patch($p$whimwren_private.model_domain_normalize_row_successor(public.whimwren_agent_bindings,public.whimwren_memories)$p$,
  $p$'{"service":"clued-cloud/supabase"}'::jsonb$p$,
  $p$'{"service":"whimwren-cloud/supabase"}'::jsonb$p$, 1);
select pg_temp.b8dsplit_patch($p$whimwren_private.model_domain_normalize_row_successor(public.whimwren_agent_bindings,public.whimwren_memories)$p$,
  $p$jsonb_build_object('service','clued-cloud/supabase')$p$,
  $p$jsonb_build_object('service','whimwren-cloud/supabase')$p$, 1);

do $check$
declare b text; f regprocedure; plan jsonb; raw jsonb;
begin
  foreach f in array array[
    'public.whimwren_model_dataset_split_bootstrap_commit_candidate(text,jsonb)',
    'public.whimwren_model_dataset_split_bootstrap_readiness_candidate(text,jsonb)',
    'public.whimwren_model_dataset_split_verify_successor_candidate(text,jsonb)',
    'public.whimwren_model_dataset_split_verify_candidate(text,jsonb)',
    'whimwren_private.dataset_split_grant_correction_context_v1(uuid,uuid)',
    'whimwren_private.model_domain_bootstrap_exact_plan_candidate()',
    'whimwren_private.model_domain_bootstrap_recognizer_constant_candidate()',
    'whimwren_private.model_domain_source_candidate(public.whimwren_agent_bindings,jsonb)',
    'whimwren_private.model_domain_source_successor(public.whimwren_agent_bindings,jsonb)',
    'whimwren_private.model_domain_normalize_row_successor(public.whimwren_agent_bindings,public.whimwren_memories)']::regprocedure[] loop
    b := pg_get_functiondef(f);
    if b ~ '(clued\.model-program|clued\.model-dataset-split|clued\.model-domain|clued-cloud/supabase|fc83a4a1|8a975c42)' then
      raise exception 'whimwren_b8dsplit_old_name_left: %', f;
    end if;
  end loop;
  plan := whimwren_private.model_domain_bootstrap_exact_plan_candidate();
  raw := (plan->>'raw_utf8')::jsonb;
  if plan->>'source_sha256' is distinct from 'db8c60635625ffaec8a5ce2d4ba3a036d0338348e52288e50c7319efc82c924f'
     or encode(extensions.digest(convert_to(plan->>'raw_utf8','UTF8'),'sha256'),'hex') is distinct from plan->>'source_sha256'
     or plan->>'source_resource' !~ '/DatasetSplitBootstrapPlan\.db8c6063\.json$'
     or raw->>'schema' is distinct from 'whimwren.model-dataset-split-bootstrap-exact/1'
     or raw->'subject'->>'definition_id' is distinct from 'whimwren.model-program.DatasetSplit'
     or whimwren_private.model_domain_bootstrap_recognizer_constant_candidate()->'subject'->>'definition_id'
        is distinct from 'whimwren.model-program.DatasetSplit' then
    raise exception 'whimwren_b8dsplit_plan_or_constant_invalid';
  end if;
  if whimwren_private.storage_contract_id_v1('clued.model-program.DatasetSplit') is distinct from 'whimwren.model-program.DatasetSplit'
     or whimwren_private.storage_contract_id_legacy_v1('whimwren.model-program.DatasetSplit') is distinct from 'clued.model-program.DatasetSplit'
     or whimwren_private.storage_contract_id_v1('clued.model-dataset-split-bootstrap-exact/1') is distinct from 'whimwren.model-dataset-split-bootstrap-exact/1'
     or whimwren_private.storage_contract_id_v1('clued.model-domain-server-preparation/1') is distinct from 'whimwren.model-domain-server-preparation/1'
     or whimwren_private.storage_contract_id_v1('clued.storage-account-scope/3') is distinct from 'whimwren.storage-account-scope/3'
     or whimwren_private.storage_contract_id_legacy_v1('whimwren.resource-center-mutation-policy/1') is distinct from 'clued.resource-center-mutation-policy/1'
     or whimwren_private.storage_contract_id_v1('clued.model-owner-anchor-refs/1') is distinct from 'clued.model-owner-anchor-refs/1'
     or whimwren_private.storage_contract_id_v1('clued.independent-ci.job/3') is distinct from 'clued.independent-ci.job/3' then
    raise exception 'whimwren_b8dsplit_translation_invalid';
  end if;
  if (select count(*) from whimwren_private.b8_fn14_backup_v1 where kind = 'b8dsplit_function') <> 12 then
    raise exception 'whimwren_b8dsplit_backup_incomplete';
  end if;
end $check$;
