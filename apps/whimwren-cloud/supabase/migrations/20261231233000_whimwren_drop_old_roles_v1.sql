-- Whimwren rename, last database roles: the four earlier roles are removed. Each has had a whimwren_ successor with the
-- same memberships and privileges since B8 (20261226001000, 20261227021000), every sender uses the successor, and
-- production showed no session and no new call under the earlier names before this file was written.
--
-- The gateway functions first stop accepting the earlier gateway name. Their definitions, and what each role was
-- (login, inherit, settings, memberships, policies), are saved in whimwren_private.b8_fn14_backup_v1 (kinds
-- drop_old_role_function and drop_old_role); rollback/20261231233000_whimwren_drop_old_roles_v1.rollback.sql puts them back.
--
-- DROP OWNED needs the role's privileges: the hosted postgres is not a superuser and holds these roles with admin but
-- without inherit, so it grants itself inherit first; dropping the role removes that grant again. A role that another
-- database of the same cluster still depends on stays, without privileges here.
--
-- A database without whimwren_private (the legacy-name replay before the rename expand) is left alone.
set local lock_timeout = '5s';
set local search_path = public, extensions;

do $do$
declare
  r record;
  old_roles constant text[] := array['clued_release_turing', 'clued_storage_source_reader_v2',
    'clued_storage_source_runtime_v2', 'clued_worker_gateway'];
begin
  if to_regnamespace('whim' || 'wren_private') is null then return; end if;

  for r in select p.oid::regprocedure::text as sig, pg_get_functiondef(p.oid) as body
    from pg_catalog.pg_proc p where p.prokind = 'f' and strpos(p.prosrc, '''clued_worker_gateway'', ') > 0 loop
    insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
    values ('drop_old_role_function', r.sig, to_jsonb(r.body)) on conflict do nothing;
    execute replace(r.body, '''clued_worker_gateway'', ', '');
  end loop;
  if exists (select from pg_catalog.pg_proc p where p.prosrc ~ ('clued_' || '(release_turing|storage_source_reader_v2|storage_source_runtime_v2|worker_gateway)')) then
    raise exception 'whimwren_drop_old_roles_function_still_names_a_role: %', (select string_agg(p.oid::regprocedure::text, ', ')
      from pg_catalog.pg_proc p where p.prosrc ~ ('clued_' || '(release_turing|storage_source_reader_v2|storage_source_runtime_v2|worker_gateway)'));
  end if;

  for r in select o.* from pg_catalog.pg_roles o where o.rolname = any(old_roles) order by o.rolname loop
    insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
    values ('drop_old_role', r.rolname::text, jsonb_build_object(
      'login', r.rolcanlogin, 'inherit', r.rolinherit, 'connection_limit', r.rolconnlimit,
      'settings', coalesce((select to_jsonb(s.setconfig) from pg_catalog.pg_db_role_setting s
        where s.setrole = r.oid and s.setdatabase = 0), '[]'::jsonb),
      'member_of', coalesce((select jsonb_agg(distinct m.roleid::regrole::text) from pg_catalog.pg_auth_members m
        where m.member = r.oid), '[]'::jsonb),
      'members', coalesce((select jsonb_agg(distinct m.member::regrole::text) from pg_catalog.pg_auth_members m
        where m.roleid = r.oid and m.set_option), '[]'::jsonb),
      'policies', coalesce((select jsonb_agg(jsonb_build_object('table', y.polrelid::regclass::text, 'policy', y.polname))
        from pg_catalog.pg_policy y where r.oid = any(y.polroles)), '[]'::jsonb)))
    on conflict do nothing;

    execute format('grant %I to current_user with inherit true, set true', r.rolname);
    execute format('drop owned by %I', r.rolname);
    begin
      execute format('drop role %I', r.rolname);
    exception when dependent_objects_still_exist then
      raise warning '% kept without privileges: %', r.rolname, sqlerrm;
    end;
  end loop;
end $do$;

notify pgrst, 'reload schema';
