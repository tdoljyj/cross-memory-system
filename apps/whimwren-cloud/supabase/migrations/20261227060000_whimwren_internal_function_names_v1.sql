-- The last function names in whimwren_private that still carry the old brand get the new one:
-- ii_pub_clued_* -> ii_pub_whimwren_*, ii_priv_clued_* -> ii_priv_whimwren_*.
--
-- Production state read on 12-27: 21 such functions (20 ii_pub_, 1 ii_priv_), all in whimwren_private, owned by
-- postgres, executable by the owner only. No policy, trigger, view, default or cron job uses them. Every caller is
-- a function body: 21 public.whimwren_* entry points and 8 whimwren_private functions. Nothing outside the
-- database can call them, so no client, Worker or node changes with this file.
--
-- What it does, in one transaction:
--   1. renames each function in place, so its owner, privileges, settings and body stay as they are;
--   2. replaces the old name with the new one in every function body that calls it, and nothing else there.
-- A database that already has the new names is left as it is.
--
-- What it saves: the old and new name of each function (kind iiname_function) and the full old definition of each
-- caller (kind iiname_caller) in whimwren_private.b8_fn14_backup_v1, for the rollback file.
set local lock_timeout = '5s';
set local search_path = public, extensions;

do $$
declare
  r record;
  new_name text;
  body text;
  patched text;
begin
  if pg_catalog.to_regnamespace('whim' || 'wren_private') is null then
    return;
  end if;
  perform pg_catalog.set_config('search_path', '', true);

  for r in
    select p.oid, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid) args, p.proargtypes
      from pg_catalog.pg_proc p
     where p.pronamespace = pg_catalog.to_regnamespace('whimwren_private')
       and p.proname ~ '^ii_(pub|priv)_clued_'
     order by p.proname, p.oid
  loop
    new_name := pg_catalog.regexp_replace(r.proname, '^(ii_(?:pub|priv))_clued_', '\1_whimwren_');
    if exists (select 1 from pg_catalog.pg_proc q
                where q.pronamespace = pg_catalog.to_regnamespace('whimwren_private')
                  and q.proname = new_name and q.proargtypes = r.proargtypes) then
      raise exception 'whimwren_iiname_exists: %(%)', new_name, r.args;
    end if;
    insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value, new_value)
    values ('iiname_function', pg_catalog.format('%I(%s)', r.proname, r.args),
            pg_catalog.jsonb_build_object('name', r.proname, 'args', r.args),
            pg_catalog.jsonb_build_object('name', new_name, 'args', r.args))
    on conflict do nothing;
    execute pg_catalog.format('alter function whimwren_private.%I(%s) rename to %I', r.proname, r.args, new_name);
  end loop;

  for r in
    select p.oid, p.oid::pg_catalog.regprocedure::text sig
      from pg_catalog.pg_proc p
      join pg_catalog.pg_namespace s on s.oid = p.pronamespace
     where s.nspname in ('public', 'whimwren_private')
       and p.prokind = 'f'
       and p.prosrc ~ '\mii_(pub|priv)_clued_'
     order by 2
  loop
    body := pg_catalog.pg_get_functiondef(r.oid);
    patched := pg_catalog.regexp_replace(body, '\m(ii_(?:pub|priv))_clued_', '\1_whimwren_', 'g');
    insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value, new_value)
    values ('iiname_caller', r.sig, pg_catalog.to_jsonb(body), pg_catalog.to_jsonb(patched))
    on conflict do nothing;
    execute patched;
  end loop;

  if exists (select 1 from pg_catalog.pg_proc p
               join pg_catalog.pg_namespace s on s.oid = p.pronamespace
              where s.nspname in ('public', 'whimwren_private')
                and (p.proname ~ '^ii_(pub|priv)_clued_' or p.prosrc ~ '\mii_(pub|priv)_clued_')) then
    raise exception 'whimwren_iiname_left: an internal function still has or calls an old name';
  end if;

  perform pg_catalog.set_config('search_path', 'public, extensions', true);
end
$$;

notify pgrst, 'reload schema';
