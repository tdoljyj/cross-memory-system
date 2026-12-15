-- whimwren rename, step 1 of 2 (expand). Task 489152fa, batch B5b.
--
-- Everything the database holds under a clued name moves to a whimwren name,
-- and the old name keeps answering, so the previous Worker, the installed
-- nodes and the PostgREST callers keep working while the code moves over:
--   * schemas clued_private, clued_storage_source, clued_watchdog are renamed to
--     whimwren_private, whimwren_storage_source, whimwren_watchdog; a new schema
--     of the old name is created in their place (same owner, same USAGE/CREATE
--     grants);
--   * public tables, views and non-identity sequences clued_* are renamed to
--     whimwren_*;
--   * public functions clued_* are renamed to whimwren_*;
--   * every function body, parameter default and function-level setting that names
--     one of those objects is rewritten to the new name, so the new objects never
--     call through the old names (the later contract step drops the old names
--     without touching a body);
--   * under each old name a shim stays: a table or view becomes a security_invoker
--     view over the renamed relation, a function becomes a thin SQL wrapper that
--     calls the renamed function. Shims carry the same grants as the object they
--     stand for. A function whose signature names a table row type, a pseudo type
--     or OUT parameters cannot be wrapped (a row type of the old name is another
--     type); those are internal helpers and are listed in the notice at the end.
--   * pg_cron job commands are rewritten to the new names (job names stay).
-- Not renamed here (names only, no behaviour): indexes, constraints, policies,
-- triggers, identity sequences, roles and pg_cron job names.
-- Objects are found in the catalog when the file runs, so nothing is listed here
-- and an object added by an earlier migration is covered without an edit.
create function pg_temp.wr_rewrite(src text, tok jsonb) returns text language plpgsql as $rw$
declare
  t text;
  out text := src;
begin
  for t in select distinct g[1] from regexp_matches(src, '\m(clued_[a-z0-9_]+)\M', 'g') as m(g) loop
    if tok ? t then
      out := regexp_replace(out, '\m' || t || '\M', tok ->> t, 'g');
    end if;
  end loop;
  return out;
end
$rw$;

do $expand$
declare
  v_schemas text[] := array['clued_private', 'clued_storage_source', 'clued_watchdog'];
  v_tok jsonb := '{}'::jsonb;
  v_new_schemas text[] := '{}';
  v_public_rel jsonb := '[]'::jsonb;
  v_public_fn oid[] := '{}';
  r record;
  g record;
  s text;
  v_new text;
  v_def text;
  v_kind text;
  v_owner text;
  v_old_schema text;
  v_old_name text;
  v_wrapper oid;
  v_args text;
  v_res text;
  v_call text;
  v_body text;
  v_wrapped int := 0;
  v_skipped int := 0;
  v_views int := 0;
  v_rewritten int := 0;
  v_skipped_list text[] := '{}';
  v_events jsonb := '[]'::jsonb;
begin
  perform set_config('lock_timeout', '30s', true);
  perform set_config('statement_timeout', '600s', true);

  -- 0. the clock-source DDL observer (20261011113259) reads the old names inside the
  -- rename itself and would fail on it; the migration's own event triggers are off
  -- until the end, and the observer's verdict (the DDL touched its tables) is
  -- applied once, below.
  for r in select e.evtname, e.evtenabled from pg_event_trigger e
    where e.evtenabled <> 'D' and e.evtowner = (select oid from pg_roles where rolname = current_user)
  loop
    v_events := v_events || jsonb_build_array(jsonb_build_object('name', r.evtname, 'state', r.evtenabled));
    execute format('alter event trigger %I disable', r.evtname);
  end loop;

  -- 1. the old-to-new name map: three schemas, public relations, public functions
  foreach s in array v_schemas loop
    v_new := 'whimwren_' || substr(s, 7);
    if to_regnamespace(v_new) is not null then
      raise exception 'whimwren_expand_schema_exists:%', v_new;
    end if;
    if to_regnamespace(s) is null then
      raise exception 'whimwren_expand_schema_missing:%', s;
    end if;
    v_tok := v_tok || jsonb_build_object(s, v_new);
    v_new_schemas := v_new_schemas || v_new;
  end loop;

  for r in
    select c.oid, c.relname, c.relkind, n.nspname
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where (n.nspname = 'public' or n.nspname = any (v_schemas)) and c.relname like 'clued\_%'
      and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f') and not c.relispartition
      and not (c.relkind = 'S' and exists (select 1 from pg_depend d
        where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'i'))
    order by c.relname
  loop
    v_new := 'whimwren_' || substr(r.relname, 7);
    if length(v_new) > 63 then raise exception 'whimwren_expand_name_too_long:%', v_new; end if;
    if to_regclass(quote_ident(r.nspname) || '.' || quote_ident(v_new)) is not null then
      raise exception 'whimwren_expand_name_taken:%', v_new;
    end if;
    v_tok := v_tok || jsonb_build_object(r.relname, v_new);
    v_public_rel := v_public_rel || jsonb_build_array(jsonb_build_object('schema', r.nspname, 'name', r.relname, 'kind', r.relkind));
  end loop;

  for r in
    select distinct p.proname
    from pg_proc p
    where p.pronamespace in (select oid from pg_namespace where nspname = 'public' or nspname = any (v_schemas))
      and p.proname like 'clued\_%' and p.prokind in ('f', 'p')
      and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
  loop
    v_new := 'whimwren_' || substr(r.proname, 7);
    if length(v_new) > 63 then raise exception 'whimwren_expand_name_too_long:%', v_new; end if;
    if exists (select 1 from pg_proc where proname = v_new
        and pronamespace in (select oid from pg_namespace where nspname = 'public' or nspname = any (v_schemas))) then
      raise exception 'whimwren_expand_name_taken:%', v_new;
    end if;
    if v_tok ? r.proname and v_tok ->> r.proname is distinct from v_new then
      raise exception 'whimwren_expand_name_ambiguous:%', r.proname;
    end if;
    v_tok := v_tok || jsonb_build_object(r.proname, v_new);
  end loop;

  -- 2. renames
  foreach s in array v_schemas loop
    execute format('alter schema %I rename to %I', s, v_tok ->> s);
  end loop;
  for r in select x ->> 'schema' as nsp, x ->> 'name' as name, x ->> 'kind' as kind from jsonb_array_elements(v_public_rel) x loop
    v_kind := case r.kind when 'r' then 'table' when 'p' then 'table' when 'v' then 'view'
      when 'm' then 'materialized view' when 'S' then 'sequence' else 'foreign table' end;
    execute format('alter %s %I.%I rename to %I', v_kind, coalesce(v_tok ->> r.nsp, r.nsp), r.name, v_tok ->> r.name);
  end loop;
  for r in
    select p.oid, p.prokind, p.proname
    from pg_proc p
    where p.pronamespace in (select oid from pg_namespace where nspname = 'public' or nspname = any (v_new_schemas))
      and p.proname like 'clued\_%' and p.prokind in ('f', 'p')
      and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
  loop
    v_public_fn := v_public_fn || r.oid;
    execute format('alter %s %s rename to %I', case r.prokind when 'p' then 'procedure' else 'function' end,
      r.oid::regprocedure, v_tok ->> r.proname);
  end loop;

  -- 3. rewrite every function that still names an old object, in any schema
  for r in
    select p.oid
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where p.prokind in ('f', 'p') and n.nspname <> 'information_schema' and n.nspname !~ '^pg_'
      and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
  loop
    v_def := pg_get_functiondef(r.oid);
    v_new := pg_temp.wr_rewrite(v_def, v_tok);
    if v_new is distinct from v_def then
      execute v_new;
      v_rewritten := v_rewritten + 1;
    end if;
  end loop;

  -- 4. the old schemas come back, with the old grants
  for r in
    select o.old_name, pg_get_userbyid(n.nspowner) as owner, n.nspacl, n.nspowner
    from unnest(v_schemas) o(old_name) join pg_namespace n on n.nspname = (v_tok ->> o.old_name)
  loop
    execute format('create schema %I authorization %I', r.old_name, r.owner);
    for g in select a.grantee, a.privilege_type, a.is_grantable
      from aclexplode(coalesce(r.nspacl, acldefault('n', r.nspowner))) a where a.grantee <> r.nspowner
    loop
      execute format('grant %s on schema %I to %s%s', g.privilege_type, r.old_name,
        case when g.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(g.grantee)) end,
        case when g.is_grantable then ' with grant option' else '' end);
    end loop;
  end loop;

  -- 5. function shims: a thin wrapper under the old name, with the same grants
  for r in
    select p.oid, p.proname, p.prokind, p.pronargs, p.provariadic, p.proretset, p.provolatile, p.proacl, p.proowner,
           p.pronamespace, n.nspname,
           (select o.old_name from unnest(v_schemas) o(old_name) where v_tok ->> o.old_name = n.nspname) as old_schema
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where p.prokind in ('f', 'p') and (n.nspname = any (v_new_schemas) or p.oid = any (v_public_fn))
      and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
    order by n.nspname, p.proname, p.oid
  loop
    v_old_schema := coalesce(r.old_schema, 'public');
    v_old_name := coalesce((select k from jsonb_object_keys(v_tok) k where v_tok ->> k = r.proname limit 1), r.proname);
    if exists (
      select 1
      from pg_proc q
      cross join lateral unnest(q.proargtypes::oid[] || q.prorettype) u(t)
      join pg_type ty on ty.oid = u.t
      left join pg_type el on el.oid = ty.typelem and ty.typcategory = 'A'
      where q.oid = r.oid
        and ((ty.typtype = 'p' and ty.oid <> 'void'::regtype)
          or (ty.typrelid <> 0 and (select c.relkind from pg_class c where c.oid = ty.typrelid) <> 'c')
          or (el.oid is not null and el.typrelid <> 0 and (select c.relkind from pg_class c where c.oid = el.typrelid) <> 'c'))
    ) or exists (select 1 from pg_proc q where q.oid = r.oid and (q.proargmodes && array['o', 'b']::"char"[])) then
      v_skipped := v_skipped + 1;
      v_skipped_list := v_skipped_list || (r.nspname || '.' || r.proname);
      continue;
    end if;
    v_args := pg_get_function_arguments(r.oid);
    select string_agg(case when i = r.pronargs and r.provariadic <> 0 then 'variadic ' else '' end || '$' || i, ',' order by i)
      into v_call from generate_series(1, r.pronargs) i;
    v_call := format('%I.%I(%s)', r.nspname, r.proname, coalesce(v_call, ''));
    if r.prokind = 'p' then
      v_body := 'call ' || v_call;
      execute format('create procedure %I.%I(%s) language sql as %L', v_old_schema, v_old_name, v_args, v_body);
    else
      v_res := pg_get_function_result(r.oid);
      v_body := case when r.proretset then 'select * from ' else 'select ' end || v_call;
      execute format('create function %I.%I(%s) returns %s language sql %s as %L', v_old_schema, v_old_name, v_args, v_res,
        case r.provolatile when 'i' then 'immutable' when 's' then 'stable' else 'volatile' end, v_body);
    end if;
    select w.oid into v_wrapper from pg_proc w
      where w.pronamespace = v_old_schema::regnamespace and w.proname = v_old_name
        and w.proargtypes = (select proargtypes from pg_proc where oid = r.oid)
      order by w.oid desc limit 1;
    for g in select a.grantee from pg_proc w, aclexplode(coalesce(w.proacl, acldefault('f', w.proowner))) a
      where w.oid = v_wrapper and a.grantee <> w.proowner
    loop
      execute format('revoke all on routine %s from %s', v_wrapper::regprocedure,
        case when g.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(g.grantee)) end);
    end loop;
    for g in select a.grantee, a.is_grantable
      from pg_proc o, pg_proc w, aclexplode(coalesce(o.proacl, acldefault('f', o.proowner))) a
      where o.oid = r.oid and w.oid = v_wrapper and a.grantee <> w.proowner
    loop
      execute format('grant execute on routine %s to %s%s', v_wrapper::regprocedure,
        case when g.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(g.grantee)) end,
        case when g.is_grantable then ' with grant option' else '' end);
    end loop;
    v_wrapped := v_wrapped + 1;
  end loop;

  -- 6. relation shims: a security_invoker view under the old name, with the same grants
  for r in
    select c.oid, c.relname, c.relkind, n.nspname, c.relowner, c.relacl,
           (select o.old_name from unnest(v_schemas) o(old_name) where v_tok ->> o.old_name = n.nspname) as old_schema
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p', 'v', 'm', 'f') and not c.relispartition
      and (n.nspname = any (v_new_schemas)
        or (n.nspname = 'public' and exists (select 1 from jsonb_array_elements(v_public_rel) x
            where x ->> 'schema' = 'public' and v_tok ->> (x ->> 'name') = c.relname and x ->> 'kind' <> 'S')))
    order by n.nspname, c.relname
  loop
    v_old_schema := coalesce(r.old_schema, 'public');
    v_old_name := coalesce((select k from jsonb_object_keys(v_tok) k where v_tok ->> k = r.relname limit 1), r.relname);
    execute format('create view %I.%I with (security_invoker = true) as select * from %I.%I',
      v_old_schema, v_old_name, r.nspname, r.relname);
    for g in select a.grantee from aclexplode(coalesce((select relacl from pg_class where oid = to_regclass(format('%I.%I', v_old_schema, v_old_name))),
        acldefault('r', r.relowner))) a where a.grantee <> r.relowner
    loop
      execute format('revoke all on %I.%I from %s', v_old_schema, v_old_name,
        case when g.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(g.grantee)) end);
    end loop;
    for g in select a.grantee, a.is_grantable, string_agg(a.privilege_type, ', ' order by a.privilege_type) as privileges
      from aclexplode(coalesce(r.relacl, acldefault('r', r.relowner))) a where a.grantee <> r.relowner
      group by a.grantee, a.is_grantable
    loop
      execute format('grant %s on %I.%I to %s%s', g.privileges, v_old_schema, v_old_name,
        case when g.grantee = 0 then 'public' else quote_ident(pg_get_userbyid(g.grantee)) end,
        case when g.is_grantable then ' with grant option' else '' end);
    end loop;
    v_views := v_views + 1;
  end loop;

  -- 7. scheduled jobs call the new names (job names stay)
  if to_regclass('cron.job') is not null then
    for r in select j.jobid, j.jobname, j.schedule, j.command, j.active from cron.job j where j.command ~ '\mclued_' loop
      v_new := pg_temp.wr_rewrite(r.command, v_tok);
      if v_new is distinct from r.command then
        if exists (select 1 from pg_proc where pronamespace = 'cron'::regnamespace and proname = 'alter_job') then
          execute format('select cron.alter_job(%s, command := %L)', r.jobid, v_new);
        elsif r.jobname is not null then
          perform cron.schedule(r.jobname, r.schedule, v_new);
        end if;
      end if;
    end loop;
  end if;

  for r in select x ->> 'name' as name, x ->> 'state' as state from jsonb_array_elements(v_events) x loop
    execute format('alter event trigger %I %s', r.name,
      case r.state when 'A' then 'enable always' when 'R' then 'enable replica' else 'enable' end);
  end loop;
  if to_regclass('whimwren_private.clock_source_epoch_candidate_v1') is not null then
    update whimwren_private.clock_source_epoch_candidate_v1 set ddl_tainted = true;
  end if;

  perform pg_notify('pgrst', 'reload schema');
  raise notice 'whimwren_expand: % bodies rewritten, % function shims, % relation shims, % not wrapped (%)',
    v_rewritten, v_wrapped, v_views, v_skipped, array_to_string(v_skipped_list, ', ');
end
$expand$;

drop function pg_temp.wr_rewrite(text, jsonb);
