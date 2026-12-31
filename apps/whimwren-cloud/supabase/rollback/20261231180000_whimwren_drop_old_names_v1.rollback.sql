-- Rollback for migration 20261231180000_whimwren_drop_old_names_v1.sql. Not a migration: it is kept outside supabase/migrations and is run by hand, as one
-- transaction, only if that migration has to be undone, and before any later migration changes the same functions.
--
-- It executes every function definition the migration saved (whimwren_private.b8_fn14_backup_v1, kind
-- drop_old_name_function; this also brings back the dropped alias), restores the earlier checks and the node profile
-- schema names. The backup rows are kept, so the migration can be applied again afterwards.
begin;
set local lock_timeout = '5s';
set local search_path = public, extensions;

do $rollback$
declare
  r record;
  n integer := 0;
begin
  for r in select old_value->>'definition' def
             from whimwren_private.b8_fn14_backup_v1 where kind = 'drop_old_name_function' order by row_key loop
    execute r.def;
    n := n + 1;
  end loop;
  if n <> 23 then
    raise exception 'whimwren_drop_old_names_rollback_backup: % saved function definitions (expected 23)', n;
  end if;
  revoke all on function public.clued_owner_grant_door_consume_v1(text, jsonb) from public, anon, authenticated, service_role;
  grant execute on function public.clued_owner_grant_door_consume_v1(text, jsonb) to anon;

  alter table whimwren_private.integration_revocations_v1 drop constraint integration_revocations_v1_revoked_by_check,
    add constraint integration_revocations_v1_revoked_by_check
      check (revoked_by = any (array['USER','USER_VIA_HOST','CLUED','POLICY','SECURITY'])) not valid;
  alter table whimwren_private.integration_reauth_marks_v1 drop constraint integration_reauth_marks_v1_raised_by_check,
    add constraint integration_reauth_marks_v1_raised_by_check
      check (raised_by = any (array['CLUED','POLICY','SECURITY','SERVER'])) not valid;
  alter table whimwren_private.ci_hosted_identity_v1 drop constraint ci_hosted_identity_v1_environment_check,
    add constraint ci_hosted_identity_v1_environment_check
      check (environment = any (array['clued-admission','whimwren-admission']));

  update whimwren_private.ci_nodes_v1 c set profile = jsonb_set(c.profile, '{schema}', b.old_value->'schema')
    from whimwren_private.b8_fn14_backup_v1 b
    where b.kind = 'drop_old_name_profile' and b.row_key = c.node_id::text;
  raise notice 'whimwren_drop_old_names_rollback: % function definitions restored', n;
end $rollback$;
commit;
