-- Rollback for 20261231233000_whimwren_drop_old_roles_v1.sql.
-- It creates the four earlier roles again, gives each the privileges of its whimwren_ successor by membership, puts the
-- earlier role back on its policies and members, and restores the gateway functions that accepted both names.
-- A role that could log in comes back without a password: set one before anything signs in with it.
begin;
set local lock_timeout = '5s';
set local search_path = public, extensions;
do $$
declare
  r record;
  item text;
  successor text;
begin
  for r in select row_key, old_value from whimwren_private.b8_fn14_backup_v1 where kind = 'drop_old_role' order by row_key loop
    if to_regrole(r.row_key) is null then
      execute format('create role %I %s %s connection limit %s', r.row_key,
        case when (r.old_value->>'login')::boolean then 'login' else 'nologin' end,
        case when (r.old_value->>'inherit')::boolean then 'inherit' else 'noinherit' end,
        (r.old_value->>'connection_limit')::int);
    end if;
    for item in select jsonb_array_elements_text(r.old_value->'settings') loop
      execute format('alter role %I set %I = %L', r.row_key, split_part(item, '=', 1), substr(item, strpos(item, '=') + 1));
    end loop;
    successor := 'whimwren_' || substr(r.row_key, 7);
    if to_regrole(successor) is not null then
      execute format('grant %I to %I with inherit true, set false', successor, r.row_key);
    end if;
  end loop;
  for r in select row_key, old_value from whimwren_private.b8_fn14_backup_v1 where kind = 'drop_old_role' order by row_key loop
    for item in select jsonb_array_elements_text(r.old_value->'member_of') loop
      if to_regrole(item) is not null then execute format('grant %I to %I', item, r.row_key); end if;
    end loop;
    for item in select jsonb_array_elements_text(r.old_value->'members') loop
      if to_regrole(item) is not null and item <> current_user then execute format('grant %I to %I', r.row_key, item); end if;
    end loop;
  end loop;
  for r in select distinct p->>'table' as tbl, p->>'policy' as pol, o.row_key as role
    from whimwren_private.b8_fn14_backup_v1 o cross join lateral jsonb_array_elements(o.old_value->'policies') p
    where o.kind = 'drop_old_role' loop
    execute format('alter policy %I on %s to %s', r.pol, r.tbl, (select string_agg(distinct quote_ident(x.name), ', ')
      from (select g.rolname::text as name from pg_catalog.pg_policy y cross join lateral unnest(y.polroles) u
              join pg_catalog.pg_roles g on g.oid = u where y.polrelid = r.tbl::regclass and y.polname = r.pol
            union all select r.role) x));
  end loop;
  for r in select old_value from whimwren_private.b8_fn14_backup_v1 where kind = 'drop_old_role_function' loop
    execute r.old_value #>> '{}';
  end loop;
  delete from whimwren_private.b8_fn14_backup_v1 where kind in ('drop_old_role', 'drop_old_role_function');
end
$$;
notify pgrst, 'reload schema';
commit;
