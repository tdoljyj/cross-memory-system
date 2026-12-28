-- Whimwren rename B8: drop the old-name forwarding shells and rename the last old names the database itself holds.
--
-- Production state this file was written against (read 2026-12-26):
-- * clued_private: 919 functions and 271 views, every one a forwarder to the whimwren object of the same role;
--   clued_watchdog: 1 function (projection_watchdog_snapshot() -> whimwren_watchdog); clued_storage_source: empty;
--   public: 260 clued_* functions and 21 clued_* views (their 21 row types and 21 array types go with the views).
--   Nothing outside these sets depends on them (pg_depend), no other function body, view, policy, default, cron job,
--   function setting or role setting names them, and the gateway logs show no clued_* RPC call for more than 24 hours.
-- * 36 row-level security policies on whimwren tables still carry a clued_ name prefix.
-- * Two sequences owned by whimwren tables keep their old names (public.clued_context_events_id_seq,
--   public.clued_project_mentions_id_seq).
-- * Two transaction-local settings are still named clued.credential_internal_v1 and
--   clued.issuer_credential_context_v1. Each is set and read only inside database functions, in the same
--   transaction; no client sets them.
--
-- One shell is kept: public.clued_owner_grant_door_consume_v1(text, jsonb). Registered nodes still call it by that
-- name (work/independent-ci-resident-v1/upgrader/src/grant-client.mjs, DOOR_RPC), and changing any byte of
-- upgrader/src makes every node reinstall. It is retired like this: the next upgrader change that needs a reinstall
-- anyway switches DOOR_RPC to whimwren_owner_grant_door_consume_v1; after every registered node has been reinstalled
-- with it, a new migration drops this shell (and the rename map row keep-b8-grant-door-shell goes with it).
--
-- This file:
--   1. Stops unless the shells are still unused: no object outside the shell set depends on one, and no other function
--      body names clued_private, clued_watchdog, clued_storage_source, a public clued_* function or a public clued_*
--      view. (Clients that call a shell directly over a database connection cannot be seen from here: the release
--      workflow and the scripts that did must already use the whimwren names before this file is merged.)
--   2. Saves every shell's definition, owner, privileges and comment, and every schema's owner and privileges, in
--      whimwren_private.b8_fn14_backup_v1 (kinds b8drop_schema, b8drop_function, b8drop_view).
--   3. Drops the public clued_* views and functions (all but the kept shell) and the three clued_* schemas, then checks that no object outside
--      the shell set went with them.
--   4. Renames the 36 policies (clued_ prefix -> whimwren_) and the two sequences (kinds b8drop_policy,
--      b8drop_sequence).
--   5. Renames the two settings in every function body that uses them, after saving each old body
--      (kind b8drop_setting_function): all set and read sites change together, so no reader is left on the old name.
--   6. Asks PostgREST to reload its schema cache.
-- A second run changes nothing. Rollback: supabase/rollback/20261227020000_… restores everything from the backup rows.
--
-- A database without whimwren_private (the legacy-name replay before the rename expand) is left alone.
set local lock_timeout = '5s';
set local search_path = public, extensions;

do $do$
declare
  r record;
  n integer;
  fn_before bigint;
  rel_before bigint;
  fn_after bigint;
  rel_after bigint;
  body text;
  fn_calls text;
  users text;
  view_names text;
begin
  if to_regnamespace('whim' || 'wren_private') is null then return; end if;
  -- Every name below is printed schema-qualified.
  perform pg_catalog.set_config('search_path', '', true);

  create temp table b8drop_fn on commit drop as
    select p.oid, n.nspname, p.proname
      from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
     where n.nspname in ('clued_private', 'clued_watchdog', 'clued_storage_source')
        or (n.nspname = 'public' and p.proname like 'clued\_%'
            and p.proname <> 'clued_owner_grant_door_consume_v1');
  create temp table b8drop_rel on commit drop as
    select c.oid, n.nspname, c.relname, c.relkind
      from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
     where n.nspname in ('clued_private', 'clued_watchdog', 'clued_storage_source')
        or (n.nspname = 'public' and c.relname like 'clued\_%' and c.relkind = 'v');
  create temp table b8drop_typ on commit drop as
    select t.oid from pg_catalog.pg_type t
     where t.typrelid in (select oid from b8drop_rel)
        or t.typelem in (select t2.oid from pg_catalog.pg_type t2 where t2.typrelid in (select oid from b8drop_rel));

  -- 1. Guards.
  select count(*) into n from b8drop_rel where relkind <> 'v';
  if n > 0 then
    raise exception 'whimwren_b8drop_not_a_shell: % relation(s) in the old schemas are not views', n;
  end if;
  select count(*) into n
    from pg_catalog.pg_type t join pg_catalog.pg_namespace s on s.oid = t.typnamespace
   where (s.nspname in ('clued_private', 'clued_watchdog', 'clued_storage_source')
          or (s.nspname = 'public' and t.typname like '%clued\_%'))
     and t.oid not in (select oid from b8drop_typ);
  if n > 0 then
    raise exception 'whimwren_b8drop_not_a_shell: % type(s) in the old names are not view row types', n;
  end if;
  select count(*) into n
    from b8drop_fn f join pg_catalog.pg_proc p on p.oid = f.oid
   where p.prosrc not like '%whimwren%';
  if n > 0 then
    raise exception 'whimwren_b8drop_not_a_shell: % old-name function(s) do not forward to a whimwren object', n;
  end if;
  select count(*) into n
    from pg_catalog.pg_depend d
   where ((d.refclassid = 'pg_catalog.pg_proc'::regclass and d.refobjid in (select oid from b8drop_fn))
       or (d.refclassid = 'pg_catalog.pg_class'::regclass and d.refobjid in (select oid from b8drop_rel))
       or (d.refclassid = 'pg_catalog.pg_type'::regclass and d.refobjid in (select oid from b8drop_typ)))
     and not ((d.classid = 'pg_catalog.pg_proc'::regclass and d.objid in (select oid from b8drop_fn))
           or (d.classid = 'pg_catalog.pg_class'::regclass and d.objid in (select oid from b8drop_rel))
           or (d.classid = 'pg_catalog.pg_type'::regclass and d.objid in (select oid from b8drop_typ))
           or (d.classid = 'pg_catalog.pg_rewrite'::regclass
               and d.objid in (select w.oid from pg_catalog.pg_rewrite w where w.ev_class in (select oid from b8drop_rel))));
  if n > 0 then
    raise exception 'whimwren_b8drop_still_used: % object(s) outside the shell set depend on a shell', n;
  end if;
  -- A call (name followed by "(") of a public shell function, a schema-qualified public shell name, or a public
  -- shell view name. Quoted names used only as dispatch keys (whimwren_ci_hosted_rpc_v1 and
  -- whimwren_script_identity_rpc_v1 still accept old RPC names and call the whimwren functions directly) are not calls.
  select '\m(' || coalesce(pg_catalog.string_agg(distinct proname, '|'), 'clued_private') || ')\s*\('
    into fn_calls from b8drop_fn where nspname = 'public';
  select '\m(' || coalesce(pg_catalog.string_agg(distinct relname, '|'), 'clued_private') || ')\M'
    into view_names from b8drop_rel where nspname = 'public';
  select count(*), pg_catalog.string_agg(p.oid::pg_catalog.regprocedure::text, ', ' order by 1)
    into n, users
    from pg_catalog.pg_proc p join pg_catalog.pg_namespace s on s.oid = p.pronamespace
   where p.oid not in (select oid from b8drop_fn)
     and s.nspname not in ('pg_catalog', 'information_schema') and s.nspname !~ '^pg_(toast_)?temp_'
     and (p.prosrc ~ '\m(clued_private|clued_watchdog|clued_storage_source)\.'
          or p.prosrc ~ '\mpublic\.clued_' or p.prosrc ~ fn_calls or p.prosrc ~ view_names);
  if n > 0 then
    raise exception 'whimwren_b8drop_still_used: % other function body(ies) still name a shell: %', n, users;
  end if;
  if to_regclass('cron.job') is not null then
    execute $q$select count(*) from cron.job
                where command ~ '\m(clued_private|clued_watchdog|clued_storage_source)\.' or command ~ '\mclued_[a-z0-9_]+\s*\('$q$
       into n;
    if n > 0 then
      raise exception 'whimwren_b8drop_still_used: % cron job(s) still call an old name', n;
    end if;
  end if;

  -- 2. Backups.
  insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
  select 'b8drop_schema', s.nspname,
         jsonb_build_object('owner', s.nspowner::regrole::text, 'acl', s.nspacl::text[],
                            'comment', pg_catalog.obj_description(s.oid, 'pg_namespace'))
    from pg_catalog.pg_namespace s
   where s.nspname in ('clued_private', 'clued_watchdog', 'clued_storage_source')
  on conflict do nothing;

  insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
  select 'b8drop_function', f.oid::regprocedure::text,
         jsonb_build_object('definition', pg_catalog.pg_get_functiondef(f.oid),
                            'kind', case p.prokind when 'p' then 'procedure' else 'function' end,
                            'owner', p.proowner::regrole::text, 'acl', p.proacl::text[],
                            'comment', pg_catalog.obj_description(f.oid, 'pg_proc'))
    from b8drop_fn f join pg_catalog.pg_proc p on p.oid = f.oid
  on conflict do nothing;

  insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
  select 'b8drop_view', pg_catalog.format('%I.%I', v.nspname, v.relname),
         jsonb_build_object(
           'definition', pg_catalog.format('create view %I.%I%s as %s', v.nspname, v.relname,
             case when c.reloptions is null then ''
                  else ' with (' || pg_catalog.array_to_string(c.reloptions, ', ') || ')' end,
             pg_catalog.pg_get_viewdef(v.oid)),
           'owner', c.relowner::regrole::text, 'acl', c.relacl::text[],
           'comment', pg_catalog.obj_description(v.oid, 'pg_class'),
           'column_comments', (select jsonb_object_agg(a.attname, d.description)
                                 from pg_catalog.pg_attribute a
                                 join pg_catalog.pg_description d
                                   on d.objoid = a.attrelid and d.classoid = 'pg_catalog.pg_class'::regclass
                                  and d.objsubid = a.attnum
                                where a.attrelid = v.oid and a.attnum > 0))
    from b8drop_rel v join pg_catalog.pg_class c on c.oid = v.oid
  on conflict do nothing;

  -- 3. Drop. Everything removed here is a shell; the counts below prove that nothing else went with them.
  select count(*) into fn_before from pg_catalog.pg_proc where oid not in (select oid from b8drop_fn);
  select count(*) into rel_before from pg_catalog.pg_class where oid not in (select oid from b8drop_rel)
                                                         and relkind not in ('i', 'I');
  for r in select nspname, relname from b8drop_rel where nspname = 'public' loop
    execute pg_catalog.format('drop view if exists %I.%I cascade', r.nspname, r.relname);
  end loop;
  for r in select f.oid, f.nspname, f.proname from b8drop_fn f where f.nspname = 'public' loop
    if exists (select 1 from pg_catalog.pg_proc where oid = r.oid) then
      execute pg_catalog.format('drop routine %I.%I(%s) cascade', r.nspname, r.proname,
                                pg_catalog.pg_get_function_identity_arguments(r.oid));
    end if;
  end loop;
  drop schema if exists clued_private cascade;
  drop schema if exists clued_watchdog cascade;
  drop schema if exists clued_storage_source cascade;
  select count(*) into fn_after from pg_catalog.pg_proc;
  select count(*) into rel_after from pg_catalog.pg_class where relkind not in ('i', 'I');
  if fn_after <> fn_before or rel_after <> rel_before then
    raise exception 'whimwren_b8drop_cascade: functions % -> %, relations % -> % outside the shell set',
      fn_before, fn_after, rel_before, rel_after;
  end if;

  -- 4. Policy and sequence names.
  for r in select pol.polrelid, pol.polname,
                  pg_catalog.regexp_replace(pol.polname, '^clued_', 'whimwren_') new_name,
                  pg_catalog.format('%I.%I', s.nspname, c.relname) tbl
             from pg_catalog.pg_policy pol
             join pg_catalog.pg_class c on c.oid = pol.polrelid
             join pg_catalog.pg_namespace s on s.oid = c.relnamespace
            where pol.polname like 'clued\_%' loop
    if exists (select 1 from pg_catalog.pg_policy p2 where p2.polrelid = r.polrelid and p2.polname = r.new_name) then
      raise exception 'whimwren_b8drop_policy_exists: % on %', r.new_name, r.tbl;
    end if;
    insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value, new_value)
    values ('b8drop_policy', r.tbl || ' ' || r.polname, to_jsonb(r.polname), to_jsonb(r.new_name))
    on conflict do nothing;
    execute pg_catalog.format('alter policy %I on %s rename to %I', r.polname, r.tbl, r.new_name);
  end loop;
  if exists (select 1 from pg_catalog.pg_policy where polname ilike '%clued%') then
    raise exception 'whimwren_b8drop_policy_left: a policy name still contains clued';
  end if;

  for r in select s.nspname, c.relname, pg_catalog.regexp_replace(c.relname, '^clued_', 'whimwren_') new_name
             from pg_catalog.pg_class c join pg_catalog.pg_namespace s on s.oid = c.relnamespace
            where c.relkind = 'S' and c.relname like 'clued\_%' loop
    if to_regclass(pg_catalog.format('%I.%I', r.nspname, r.new_name)) is not null then
      raise exception 'whimwren_b8drop_sequence_exists: %.%', r.nspname, r.new_name;
    end if;
    insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value, new_value)
    values ('b8drop_sequence', r.nspname || '.' || r.relname, to_jsonb(r.relname), to_jsonb(r.new_name))
    on conflict do nothing;
    execute pg_catalog.format('alter sequence %I.%I rename to %I', r.nspname, r.relname, r.new_name);
  end loop;

  -- 5. Setting names. Every body that sets or reads one changes in this transaction.
  for r in select p.oid
             from pg_catalog.pg_proc p join pg_catalog.pg_namespace s on s.oid = p.pronamespace
            where s.nspname not in ('pg_catalog', 'information_schema') and s.nspname !~ '^pg_(toast_)?temp_'
              and (p.prosrc like '%clued.credential\_internal\_v1%'
                   or p.prosrc like '%clued.issuer\_credential\_context\_v1%') loop
    body := pg_catalog.pg_get_functiondef(r.oid);
    insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
    values ('b8drop_setting_function', r.oid::regprocedure::text, jsonb_build_object('definition', body))
    on conflict do nothing;
    execute replace(replace(body, 'clued.credential_internal_v1', 'whimwren.credential_internal_v1'),
                    'clued.issuer_credential_context_v1', 'whimwren.issuer_credential_context_v1');
  end loop;
  if exists (select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace s on s.oid = p.pronamespace
              where s.nspname !~ '^pg_(toast_)?temp_'
                and (p.prosrc like '%clued.credential\_internal\_v1%' or p.prosrc like '%clued.issuer\_credential\_context\_v1%')) then
    raise exception 'whimwren_b8drop_setting_left: a function still uses an old setting name';
  end if;

  perform pg_catalog.set_config('search_path', 'public, extensions', true);
end
$do$;

notify pgrst, 'reload schema';
