-- Rollback for 20261227080000_whimwren_internal_strings_v1.sql.
-- First deploy a Worker that sends the clued_ tool names to whimwren_oauth_call: the restored function knows only those.
-- It restores the saved function definitions. If a later migration changed one of them, its saved definition is
-- older than what runs: the file then stops and changes nothing.
begin;
set local lock_timeout = '5s';
set local search_path = '';
do $$
declare
  r record;
begin
  for r in select row_key, new_value from whimwren_private.b8_fn14_backup_v1 where kind = 'istr_function' loop
    if pg_catalog.to_regprocedure(r.row_key) is null
       or pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(r.row_key)) is distinct from r.new_value #>> '{}' then
      raise exception 'whimwren_istr_function_changed: %', r.row_key;
    end if;
  end loop;
  for r in select old_value from whimwren_private.b8_fn14_backup_v1 where kind = 'istr_function' loop
    execute r.old_value #>> '{}';
  end loop;
  delete from whimwren_private.b8_fn14_backup_v1 where kind = 'istr_function';
end
$$;
alter table if exists whimwren_private.ci_jobs_v1 alter column contract_version set default 'clued.ci-job.v1';
notify pgrst, 'reload schema';
commit;
