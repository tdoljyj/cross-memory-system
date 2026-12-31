-- Rollback for migration 20261231150000_whimwren_ci_names_v1.sql (CI, release and measurement names). Not a migration: it is
-- kept outside supabase/migrations and is run by hand, as one transaction, only if that migration has to be undone, and
-- before any later migration changes the same functions.
--
-- It executes every function definition the migration saved (whimwren_private.b8_fn14_backup_v1, kind ci_name_function).
-- Put the senders back on the old names first: the restored bodies refuse the new ones. The backup rows are kept, so the
-- migration can be applied again afterwards.
begin;
set local lock_timeout = '5s';
set local search_path = public, extensions;

do $rollback$
declare
  r record;
  n integer := 0;
begin
  for r in select old_value->>'definition' def
             from whimwren_private.b8_fn14_backup_v1 where kind = 'ci_name_function' order by row_key loop
    execute r.def;
    n := n + 1;
  end loop;
  if n <> 15 then
    raise exception 'whimwren_ci_names_rollback_backup: % saved function definitions (expected 15, kind ci_name_function)', n;
  end if;
  raise notice 'whimwren_ci_names_rollback: % function definitions restored', n;
end $rollback$;
commit;
