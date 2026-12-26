-- B8: successor roles for the two old-name roles that are still in use (12-26 production state).
--
--   clued_worker_gateway  -> whimwren_worker_gateway  (NOLOGIN; the Worker switches into it from authenticator
--                                                     with the role claim of its gateway token)
--   clued_release_turing  -> whimwren_release_turing  (LOGIN; the release job's attestation login)
--
-- The old roles stay as they are. This file only adds the new ones, each with exactly the old role's
-- memberships, role settings, privileges (tables, columns, sequences, functions, schemas, types, the
-- database and default privileges) and policy targets, and lets the five gateway functions that check the
-- role name accept either name. It sets no password: the new login role cannot log in until its password is
-- set outside this file. Nothing that runs today changes, so the file can be undone by its rollback.
-- The old roles are dropped later, by a separate file, once the token and the login have switched.
--
-- What it saves: each patched gateway function's definition (kind b8role_gateway_fn) and each policy's role
-- list (kind b8role_policy) in whimwren_private.b8_fn14_backup_v1, for the rollback file.
set local lock_timeout = '5s';
set local search_path = public, extensions;

do $$
declare
  pair record;
  r record;
  n integer;
  body text;
  patched text;
begin
  if pg_catalog.to_regnamespace('whim' || 'wren_private') is null then
    return;
  end if;
  perform pg_catalog.set_config('search_path', '', true);

  for pair in
    select * from (values ('clued_worker_gateway', 'whimwren_worker_gateway', false),
                          ('clued_release_turing', 'whimwren_release_turing', true)) v(old_name, new_name, can_login)
  loop
    if pg_catalog.to_regrole(pair.old_name) is null then
      continue;
    end if;
    if pg_catalog.to_regrole(pair.new_name) is null then
      execute pg_catalog.format('create role %I %s noinherit', pair.new_name,
        case when pair.can_login then 'login' else 'nologin' end);
    end if;
    execute pg_catalog.format('alter role %I connection limit %s', pair.new_name,
      (select a.rolconnlimit from pg_catalog.pg_roles a where a.rolname = pair.old_name));

    -- role settings (cluster-wide ones only; the old roles have no per-database ones)
    for r in
      select pg_catalog.split_part(c, '=', 1) k, pg_catalog.substr(c, pg_catalog.strpos(c, '=') + 1) v
        from pg_catalog.pg_db_role_setting s, pg_catalog.unnest(s.setconfig) c
       where s.setrole = pg_catalog.to_regrole(pair.old_name) and s.setdatabase = 0
    loop
      execute pg_catalog.format('alter role %I set %I = %L', pair.new_name, r.k, r.v);
    end loop;

    -- roles the old role is a member of, and roles that are members of it, with the same options
    for r in
      select m.roleid::pg_catalog.regrole::text g, m.inherit_option, m.set_option, m.admin_option
        from pg_catalog.pg_auth_members m where m.member = pg_catalog.to_regrole(pair.old_name)
    loop
      execute pg_catalog.format('grant %s to %I with inherit %s, set %s, admin %s',
        r.g, pair.new_name, r.inherit_option::text, r.set_option::text, r.admin_option::text);
    end loop;
    for r in
      select m.member::pg_catalog.regrole::text y, m.inherit_option, m.set_option, m.admin_option
        from pg_catalog.pg_auth_members m
       where m.roleid = pg_catalog.to_regrole(pair.old_name) and m.member <> pg_catalog.to_regrole(current_user)
    loop
      execute pg_catalog.format('grant %I to %s with inherit %s, set %s, admin %s',
        pair.new_name, r.y, r.inherit_option::text, r.set_option::text, r.admin_option::text);
    end loop;

    -- privileges: whatever the old role holds directly is granted to the new one, grant option included
    for r in
      select pg_catalog.format('grant %s on %s %s to %I%s', a.privilege_type,
               case when c.relkind = 'S' then 'sequence' else 'table' end, c.oid::pg_catalog.regclass,
               pair.new_name, case when a.is_grantable then ' with grant option' else '' end) stmt
        from pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) a
       where a.grantee = pg_catalog.to_regrole(pair.old_name)
      union all
      select pg_catalog.format('grant %s (%I) on table %s to %I%s', a.privilege_type, t.attname,
               t.attrelid::pg_catalog.regclass, pair.new_name, case when a.is_grantable then ' with grant option' else '' end)
        from pg_catalog.pg_attribute t, pg_catalog.aclexplode(t.attacl) a
       where a.grantee = pg_catalog.to_regrole(pair.old_name) and t.attnum > 0 and not t.attisdropped
      union all
      select pg_catalog.format('grant %s on %s %s to %I%s', a.privilege_type,
               case when p.prokind = 'p' then 'procedure' else 'function' end, p.oid::pg_catalog.regprocedure,
               pair.new_name, case when a.is_grantable then ' with grant option' else '' end)
        from pg_catalog.pg_proc p, pg_catalog.aclexplode(p.proacl) a
       where a.grantee = pg_catalog.to_regrole(pair.old_name)
      union all
      select pg_catalog.format('grant %s on schema %I to %I%s', a.privilege_type, s.nspname, pair.new_name,
               case when a.is_grantable then ' with grant option' else '' end)
        from pg_catalog.pg_namespace s, pg_catalog.aclexplode(s.nspacl) a
       where a.grantee = pg_catalog.to_regrole(pair.old_name)
      union all
      select pg_catalog.format('grant %s on type %s to %I%s', a.privilege_type, t.oid::pg_catalog.regtype, pair.new_name,
               case when a.is_grantable then ' with grant option' else '' end)
        from pg_catalog.pg_type t, pg_catalog.aclexplode(t.typacl) a
       where a.grantee = pg_catalog.to_regrole(pair.old_name)
      union all
      select pg_catalog.format('grant %s on database %I to %I%s', a.privilege_type, d.datname, pair.new_name,
               case when a.is_grantable then ' with grant option' else '' end)
        from pg_catalog.pg_database d, pg_catalog.aclexplode(d.datacl) a
       where a.grantee = pg_catalog.to_regrole(pair.old_name) and d.datname = pg_catalog.current_database()
      union all
      select pg_catalog.format('alter default privileges for role %s%s grant %s on %s to %I',
               x.defaclrole::pg_catalog.regrole::text,
               case when x.defaclnamespace = 0 then '' else pg_catalog.format(' in schema %I', x.defaclnamespace::pg_catalog.regnamespace::text) end,
               a.privilege_type,
               case x.defaclobjtype when 'r' then 'tables' when 'S' then 'sequences' when 'f' then 'functions'
                                    when 'T' then 'types' when 'n' then 'schemas' end, pair.new_name)
        from pg_catalog.pg_default_acl x, pg_catalog.aclexplode(x.defaclacl) a
       where a.grantee = pg_catalog.to_regrole(pair.old_name)
    loop
      execute r.stmt;
    end loop;

    -- policies that name the old role also name the new one
    for r in
      select y.oid, y.polname, y.polrelid::pg_catalog.regclass::text tbl,
             pg_catalog.array_agg(g.rolname order by g.rolname) roles
        from pg_catalog.pg_policy y, pg_catalog.unnest(y.polroles) ro(oid) join pg_catalog.pg_roles g on g.oid = ro.oid
       where pg_catalog.to_regrole(pair.old_name) = any (y.polroles)
         and not (pg_catalog.to_regrole(pair.new_name) = any (y.polroles))
       group by y.oid, y.polname, y.polrelid
    loop
      insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value, new_value)
        values ('b8role_policy', r.tbl || ' ' || r.polname, pg_catalog.to_jsonb(r.roles),
                pg_catalog.to_jsonb(r.roles || pair.new_name))
        on conflict do nothing;
      execute pg_catalog.format('alter policy %I on %s to %s', r.polname, r.tbl,
        (select pg_catalog.string_agg(pg_catalog.quote_ident(x), ', ') from pg_catalog.unnest(r.roles || pair.new_name) x));
    end loop;
  end loop;

  -- The gateway functions check the role by name, both the role they run as and the role claim of the token
  -- (claims->>'role'): accept either name while both roles exist.
  for r in
    select p.oid, p.oid::pg_catalog.regprocedure::text sig from pg_catalog.pg_proc p
      join pg_catalog.pg_namespace s on s.oid = p.pronamespace
     where p.prosrc ~ 'is distinct from ''clued_worker_gateway'''
       and s.nspname !~ '^pg_(toast_)?temp_'
  loop
    body := pg_catalog.pg_get_functiondef(r.oid);
    patched := pg_catalog.regexp_replace(body,
      '((pg_catalog\.)?current_setting\(''role'',\s*true\)|(?<![:.[:alnum:]_])[a-z_0-9]+->>''role'') is distinct from ''clued_worker_gateway''',
      'coalesce(\1, '''') not in (''clued_worker_gateway'', ''whimwren_worker_gateway'')', 'g');
    insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value, new_value)
      values ('b8role_gateway_fn', r.sig, pg_catalog.to_jsonb(body), pg_catalog.to_jsonb(patched))
      on conflict do nothing;
    execute patched;
  end loop;
  select count(*), pg_catalog.string_agg(p.oid::pg_catalog.regprocedure::text, ', ') into n, body
    from pg_catalog.pg_proc p join pg_catalog.pg_namespace s on s.oid = p.pronamespace
   where p.prosrc ~ 'is distinct from ''clued_worker_gateway''' and s.nspname !~ '^pg_(toast_)?temp_';
  if n > 0 then
    raise exception 'whimwren_b8role_gateway_check: % function(s) still accept only the old gateway role: %', n, body;
  end if;

  perform pg_catalog.set_config('search_path', 'public, extensions', true);
end
$$;

notify pgrst, 'reload schema';
