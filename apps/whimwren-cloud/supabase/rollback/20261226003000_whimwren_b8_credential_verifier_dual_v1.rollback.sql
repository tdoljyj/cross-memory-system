-- Rollback for migration 20261226003000_whimwren_b8_credential_verifier_dual_v1.sql (credential verifiers cv1 and
-- cv2 both accepted). Not a migration: it is kept outside supabase/migrations and is run by hand, as one transaction,
-- only if that migration has to be undone.
--
-- It is valid only while no cv2 value has been written. Step 1 writes none, so this holds until step 2 ships; the
-- first statement below checks it and stops the file if any credential column or rotation request holds a cv2 value.
--
-- What it does:
--   1. Executes every function definition the migration saved in whimwren_private.b8_fn14_backup_v1
--      (kind b8cv2_function), restoring the exact bodies production had before.
--   2. Puts back the nine check constraints saved there (kind b8cv2_constraint) under their own names.
--   3. Drops credential_verifiers_v2, credential_verifier_v2 and credential_request_matches_v2, which nothing calls
--      any more once the old bodies are back.
-- The backup rows are kept, so the migration can be applied again afterwards (it skips nothing it has not changed).
begin;
set local lock_timeout = '5s';
set local search_path = public, extensions;

do $rollback$
declare
  r record;
  n integer := 0;
  m integer := 0;
begin
  if exists (select from public.whimwren_agent_bindings where token_hash like 'cv2:%')
     or exists (select from whimwren_private.resource_center_bindings_v1 where token_hash like 'cv2:%')
     or exists (select from whimwren_private.resource_center_writer_bindings_v1 where token_hash like 'cv2:%')
     or exists (select from whimwren_private.resource_center_renewals_v1 where token_hash like 'cv2:%')
     or exists (select from whimwren_private.resource_center_mutations_v1 where authority_token_hash like 'cv2:%')
     or exists (select from whimwren_private.resource_center_rotations_v1
                 where old_token_hash like 'cv2:%' or old_reader_hash like 'cv2:%' or old_writer_hash like 'cv2:%'
                    or request::text like '%"cv2:%')
     or exists (select from whimwren_private.issuer_credentials_v1 where verifier like 'cv2:%') then
    raise exception 'whimwren_b8cv2_rollback_refused: a cv2 value is stored; this rollback would lock it out';
  end if;

  for r in select row_key, old_value->>'definition' def
             from whimwren_private.b8_fn14_backup_v1 where kind = 'b8cv2_function' order by row_key loop
    execute r.def;
    n := n + 1;
  end loop;
  if n = 0 then
    raise exception 'whimwren_b8cv2_rollback_no_backup: no saved function definitions (kind b8cv2_function)';
  end if;

  for r in select old_value->>'table' tbl, old_value->>'name' conname, old_value->>'definition' def
             from whimwren_private.b8_fn14_backup_v1 where kind = 'b8cv2_constraint' order by row_key loop
    execute format('alter table %s drop constraint if exists %I, add constraint %I %s', r.tbl, r.conname, r.conname, r.def);
    m := m + 1;
  end loop;
  if m <> 9 then
    raise exception 'whimwren_b8cv2_rollback_constraints: % saved constraints (expected 9)', m;
  end if;

  drop function if exists whimwren_private.credential_verifiers_v2(text);
  drop function if exists whimwren_private.credential_verifier_v2(text);
  drop function if exists whimwren_private.credential_request_matches_v2(jsonb, jsonb);
  raise notice 'whimwren_b8cv2_rollback: % function definitions and % constraints restored', n, m;
end
$rollback$;

commit;
