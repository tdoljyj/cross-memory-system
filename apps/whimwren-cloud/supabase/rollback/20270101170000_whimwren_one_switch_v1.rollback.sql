-- Rollback for migration 20270101170000_whimwren_one_switch_v1.sql. Not a migration: it is kept outside supabase/migrations and is run by hand, as one
-- transaction, only if that migration has to be undone, and before any later migration changes the same functions.
--
-- It executes every function definition the migration saved (whimwren_private.b8_fn14_backup_v1, kind
-- one_switch_function), the Grant door alias with its grant included, then restores the earlier check, resource kinds
-- and comments. The backup rows are kept, so the migration can be applied again afterwards.
begin;
set local lock_timeout = '5s';
set local search_path = public, extensions;

do $rollback$
declare
  r record;
  c text;
  n integer := 0;
begin
  for r in select old_value->>'definition' def
             from whimwren_private.b8_fn14_backup_v1 where kind = 'one_switch_function' order by row_key loop
    execute r.def;
    n := n + 1;
  end loop;
  if n <> 19 then
    raise exception 'whimwren_one_switch_rollback_backup: % saved function definitions (expected 19)', n;
  end if;
  revoke all on function public.clued_owner_grant_door_consume_v1(text, jsonb) from public;
  grant execute on function public.clued_owner_grant_door_consume_v1(text, jsonb) to anon;

  alter table whimwren_private.ci_publish_keys_v1 drop constraint ci_publish_keys_v1_check_name_check,
    add constraint ci_publish_keys_v1_check_name_check check (check_name = any (array['gitleaks', 'trivy',
      'contract-placement', 'kooyumi-admission-verified', 'kooyumi-merge-slot', 'kooyumi-work-admission',
      'whimwren-admission-verified', 'whimwren-merge-slot', 'whimwren-work-admission']));
  update whimwren_private.work_claim_resource_kinds k set note = b.old_value->>'note',
    doors = array(select jsonb_array_elements_text(b.old_value->'doors'))
  from whimwren_private.b8_fn14_backup_v1 b where b.kind = 'one_switch_resource_kind' and b.row_key = k.kind;

  comment on table public.whimwren_memories is
    'User-owned Clued memories exposed through authenticated RLS only.';
  comment on function public.whimwren_oauth_call(text,jsonb) is
    'Dispatches an authenticated Supabase OAuth client to its private, revocable Clued Binding.';
  comment on table whimwren_private.context_archive_batches_v1 is
    'Index of context archive batches (format clued.context-archive/1). Kept permanently; member_ids is emptied once the batch is archived.';
  for c in select a.attname from pg_attribute a
    where a.attrelid = 'whimwren_private.ci_nodes_v1'::regclass
      and col_description(a.attrelid, a.attnum) = 'Deprecated (DESIGN G5): never written; liveness is whimwren_private.ci_node_liveness_v1.' loop
    execute format('comment on column whimwren_private.ci_nodes_v1.%I is %L', c,
      'Deprecated (DESIGN G5): never written; liveness is clued_private.ci_node_liveness_v1.');
  end loop;
  raise notice 'whimwren_one_switch_rollback: % function definitions restored', n;
end $rollback$;

notify pgrst, 'reload schema';
commit;
