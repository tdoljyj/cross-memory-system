-- Rollback for 20261227060000_whimwren_internal_function_names_v1.sql.
-- It renames the functions back and restores the callers' saved definitions. If a later migration changed one of
-- those callers, its saved definition is older than what runs: the file then stops and changes nothing.
begin;
set local lock_timeout = '5s';
set local search_path = '';
do $$
declare
  r record;
begin
  for r in select row_key, new_value from whimwren_private.b8_fn14_backup_v1 where kind = 'iiname_caller' loop
    if pg_catalog.to_regprocedure(r.row_key) is null
       or pg_catalog.pg_get_functiondef(pg_catalog.to_regprocedure(r.row_key)) is distinct from r.new_value #>> '{}' then
      raise exception 'whimwren_iiname_caller_changed: %', r.row_key;
    end if;
  end loop;
  for r in select old_value, new_value from whimwren_private.b8_fn14_backup_v1 where kind = 'iiname_function' loop
    execute pg_catalog.format('alter function whimwren_private.%I(%s) rename to %I',
      r.new_value ->> 'name', r.new_value ->> 'args', r.old_value ->> 'name');
  end loop;
  for r in select old_value from whimwren_private.b8_fn14_backup_v1 where kind = 'iiname_caller' loop
    execute r.old_value #>> '{}';
  end loop;
  delete from whimwren_private.b8_fn14_backup_v1 where kind in ('iiname_function', 'iiname_caller');
end
$$;
notify pgrst, 'reload schema';
commit;
