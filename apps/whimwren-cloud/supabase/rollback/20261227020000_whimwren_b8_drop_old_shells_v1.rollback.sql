-- Rollback for migration 20261227020000_whimwren_b8_drop_old_shells_v1.sql (old-name shells dropped, old policy,
-- sequence and setting names renamed). Not a migration: it is kept outside supabase/migrations and is run by hand, as
-- one transaction, only if that migration has to be undone.
--
-- What it does, from the rows the migration saved in whimwren_private.b8_fn14_backup_v1:
--   1. Recreates the three schemas (b8drop_schema) with their owner, privileges and comment.
--   2. Recreates every shell view (b8drop_view) and function (b8drop_function). They are created in rounds, because a
--      view can use a shell function and a function can take a view's row type; a round creates whatever can be
--      created, and the file stops if a round creates nothing while some are still missing.
--   3. Restores each one's owner, privileges (in their saved order) and comments.
--   4. Renames the policies and sequences back (b8drop_policy, b8drop_sequence) and executes the saved bodies of the
--      functions that used the old setting names (b8drop_setting_function).
-- The roles named in the saved privileges must still exist under the names they had when the migration ran: if a role
-- was renamed afterwards, undo that rename first. The backup rows are kept, so the migration can be applied again.
begin;
set local lock_timeout = '5s';
set local search_path = '';
set local check_function_bodies = off;

do $rollback$
declare
  r record;
  g record;
  made integer;
  missing integer;
  round integer := 0;
  n_schema integer := 0;
  n_fn integer := 0;
  n_view integer := 0;
  obj text;
begin
  -- 1. Schemas.
  for r in select row_key, old_value v from whimwren_private.b8_fn14_backup_v1 where kind = 'b8drop_schema' loop
    execute pg_catalog.format('create schema if not exists %I', r.row_key);
    execute pg_catalog.format('alter schema %I owner to %I', r.row_key, r.v->>'owner');
    if r.v->'acl' is not null and r.v->'acl' <> 'null'::jsonb then
      execute pg_catalog.format('revoke all on schema %I from public, %I', r.row_key, r.v->>'owner');
      for g in select a.grantee, a.privilege_type, a.is_grantable
                 from pg_catalog.aclexplode(array(select pg_catalog.jsonb_array_elements_text(r.v->'acl'))::pg_catalog.aclitem[]) a loop
        execute pg_catalog.format('grant %s on schema %I to %s%s', g.privilege_type, r.row_key,
          case when g.grantee = 0 then 'public' else g.grantee::regrole::text end,
          case when g.is_grantable then ' with grant option' else '' end);
      end loop;
    end if;
    if r.v->>'comment' is not null then
      execute pg_catalog.format('comment on schema %I is %L', r.row_key, r.v->>'comment');
    end if;
    n_schema := n_schema + 1;
  end loop;

  -- 2. Views and functions, in rounds.
  create temp table b8drop_pending on commit drop as
    select kind, row_key, old_value v from whimwren_private.b8_fn14_backup_v1
     where kind in ('b8drop_view', 'b8drop_function')
       and case kind when 'b8drop_view' then to_regclass(row_key) is null
                     else to_regprocedure(row_key) is null end;
  loop
    round := round + 1;
    made := 0;
    for r in select kind, row_key, v from b8drop_pending loop
      begin
        execute r.v->>'definition';
        delete from b8drop_pending where kind = r.kind and row_key = r.row_key;
        made := made + 1;
      exception when others then
        null;
      end;
    end loop;
    select count(*) into missing from b8drop_pending;
    exit when missing = 0;
    if made = 0 then
      raise exception 'whimwren_b8drop_rollback_stuck: % object(s) could not be recreated (round %)', missing, round;
    end if;
  end loop;

  -- 3. Owners, privileges and comments.
  for r in select kind, row_key, old_value v from whimwren_private.b8_fn14_backup_v1
            where kind in ('b8drop_view', 'b8drop_function') loop
    if r.kind = 'b8drop_view' then
      obj := 'table ' || r.row_key;
      execute pg_catalog.format('alter view %s owner to %I', r.row_key, r.v->>'owner');
      n_view := n_view + 1;
    else
      obj := (r.v->>'kind') || ' ' || r.row_key;
      execute pg_catalog.format('alter %s owner to %I', obj, r.v->>'owner');
      n_fn := n_fn + 1;
    end if;
    if r.v->'acl' is not null and r.v->'acl' <> 'null'::jsonb then
      execute pg_catalog.format('revoke all on %s from public, %I', obj, r.v->>'owner');
      for g in select a.grantee, a.privilege_type, a.is_grantable
                 from pg_catalog.aclexplode(array(select pg_catalog.jsonb_array_elements_text(r.v->'acl'))::pg_catalog.aclitem[]) a loop
        execute pg_catalog.format('grant %s on %s to %s%s', g.privilege_type, obj,
          case when g.grantee = 0 then 'public' else g.grantee::regrole::text end,
          case when g.is_grantable then ' with grant option' else '' end);
      end loop;
    end if;
    if r.v->>'comment' is not null then
      execute pg_catalog.format('comment on %s is %L', case when r.kind = 'b8drop_view' then 'view ' || r.row_key else obj end,
                                r.v->>'comment');
    end if;
    if r.kind = 'b8drop_view' and r.v->'column_comments' is not null and r.v->'column_comments' <> 'null'::jsonb then
      for g in select key, value from pg_catalog.jsonb_each_text(r.v->'column_comments') loop
        execute pg_catalog.format('comment on column %s.%I is %L', r.row_key, g.key, g.value);
      end loop;
    end if;
  end loop;

  -- 4. Policy, sequence and setting names.
  for r in select row_key, old_value #>> '{}' old_name, new_value #>> '{}' new_name
             from whimwren_private.b8_fn14_backup_v1 where kind = 'b8drop_policy' loop
    if exists (select 1 from pg_catalog.pg_policy
                where polrelid = pg_catalog.split_part(r.row_key, ' ', 1)::regclass and polname = r.new_name) then
      execute pg_catalog.format('alter policy %I on %s rename to %I', r.new_name,
                                pg_catalog.split_part(r.row_key, ' ', 1), r.old_name);
    end if;
  end loop;
  for r in select row_key, old_value #>> '{}' old_name, new_value #>> '{}' new_name
             from whimwren_private.b8_fn14_backup_v1 where kind = 'b8drop_sequence' loop
    if to_regclass(pg_catalog.split_part(r.row_key, '.', 1) || '.' || r.new_name) is not null then
      execute pg_catalog.format('alter sequence %I.%I rename to %I', pg_catalog.split_part(r.row_key, '.', 1),
                                r.new_name, r.old_name);
    end if;
  end loop;
  for r in select old_value->>'definition' def from whimwren_private.b8_fn14_backup_v1
            where kind = 'b8drop_setting_function' loop
    execute r.def;
  end loop;

  if n_schema = 0 or n_fn = 0 then
    raise exception 'whimwren_b8drop_rollback_backup: no saved shells (schemas %, functions %)', n_schema, n_fn;
  end if;
  raise notice 'whimwren_b8drop_rollback: % schemas, % functions, % views restored in % round(s)',
    n_schema, n_fn, n_view, round;
end
$rollback$;

notify pgrst, 'reload schema';
commit;
