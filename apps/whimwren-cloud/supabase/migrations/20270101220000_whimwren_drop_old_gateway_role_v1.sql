-- Whimwren rename, database roles: the last earlier role, clued_worker_gateway, is removed. 20261231233000 kept it because
-- the node contract of the sealed fleet package of that day connected as it. The package sealed since
-- (fleet-node-g20270101192618) connects as whimwren_worker_gateway, which has the same memberships and privileges, and
-- production shows no session, no owned object, no policy and no function naming the earlier role.
--
-- What the role was is saved in whimwren_private.b8_fn14_backup_v1 (kind drop_old_gateway_role); the rollback file of the
-- same name puts it back.
--
-- DROP OWNED needs the role's privileges: the hosted postgres is not a superuser and holds the role with admin but without
-- inherit, so it grants itself inherit first; dropping the role removes that grant again. A role that another database of
-- the same cluster still depends on stays, without privileges here.
--
-- A database without whimwren_private (the legacy-name replay before the rename expand) is left alone.
set local lock_timeout = '5s';
set local search_path = public, extensions;

do $do$
declare
  r record;
  old_role constant text := 'clued_worker_gateway';
begin
  if to_regnamespace('whim' || 'wren_private') is null then return; end if;

  -- None in production. A replay that installs a later gateway function under the earlier names moves it here.
  for r in select p.oid from pg_catalog.pg_proc p where p.prokind in ('f', 'p') and strpos(p.prosrc, old_role) > 0 loop
    execute replace(pg_catalog.pg_get_functiondef(r.oid), old_role, 'whimwren_worker_gateway');
  end loop;

  if to_regrole(old_role) is not null and to_regrole('whimwren_worker_gateway') is null then
    raise exception 'whimwren_drop_old_gateway_role_successor_missing';
  end if;

  for r in select o.* from pg_catalog.pg_roles o where o.rolname = old_role loop
    insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
    values ('drop_old_gateway_role', r.rolname::text, jsonb_build_object(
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
