-- Rollback for 20270101060000_storage_library_names_v1.sql: puts the four saved function definitions back.
-- A function changed again by a later migration stops the rollback; undo that migration first.
-- The Worker and kernel code of the same pull request must be reverted with it, and so must the account's registered
-- root, tracks and paths once they carry the new folder names.
begin;
set local lock_timeout = '5s';
set local search_path = public, extensions;
do $$
declare r record;
begin
  for r in select row_key, old_value #>> '{}' old_body, new_value #>> '{}' new_body
      from whimwren_private.b8_storage_backup_v1 where kind = 'library_names_function' order by row_key loop
    if pg_get_functiondef(r.row_key::regprocedure) = r.old_body then continue; end if;
    if pg_get_functiondef(r.row_key::regprocedure) is distinct from r.new_body then
      raise exception 'whimwren_library_names_rollback_body_changed: %', r.row_key;
    end if;
    execute r.old_body;
  end loop;
  delete from whimwren_private.b8_storage_backup_v1 where kind = 'library_names_function';
end $$;
notify pgrst, 'reload schema';
commit;
