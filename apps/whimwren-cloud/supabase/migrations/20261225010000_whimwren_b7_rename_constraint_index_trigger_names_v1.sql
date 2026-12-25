-- Whimwren rename B7: constraint, index and trigger names, task 489152fa.
--
-- 20261217000000_whimwren_db_rename_expand_v1 renamed the tables to whimwren_* and left the names of their
-- constraints, indexes and triggers alone. This file renames those that still start with clued_ on the public
-- whimwren_* tables: the leading clued_ becomes whimwren_, the rest of the name stays. Names only: no definition,
-- row, grant or lock setting changes, nothing is dropped or rebuilt.
--   * constraints: ALTER TABLE ... RENAME CONSTRAINT. A primary key, unique or exclusion constraint owns the index
--     of the same name, and that index follows the constraint; it is not renamed on its own.
--   * other indexes: ALTER INDEX ... RENAME TO.
--   * triggers: ALTER TRIGGER ... ON ... RENAME TO.
-- Objects are found in the catalog when the file runs (as in the expand step), so a database with fewer or more of
-- them is covered without an edit and a second run changes nothing. Production as read for this change had 171 such
-- names: 113 constraints (21 of them own an index), 48 other indexes and 10 triggers. A database built from every
-- migration file also has the never-applied P5 tables' objects and, on PostgreSQL 18, named NOT NULL constraints;
-- they are renamed the same way.
-- A new name longer than 63 bytes would be cut by PostgreSQL and is left as it is, with a notice (none in
-- production; three repository-only names). A new name that is already taken stops the file.
--
-- Ordered after 20261225003000: 20261225002000 drops and adds clued_agent_bindings_context_keys_check by that name,
-- so this file runs after it and renames the constraint it leaves. A later migration names these objects by their
-- whimwren_ names.
--
-- Nothing reads these names: no function body, view, policy, pg_cron command, Worker or script code matches a
-- constraint, index or trigger name from this set (three function bodies name an index in a comment only, and stay
-- as they are). So the previous Worker is not affected and the file is not declared breaking.
--
-- Trigger order. PostgreSQL fires the triggers of one table, timing and event in name order, so moving ten names
-- from c to w moves them after the triggers whose names sort between the two:
--   * whimwren_agent_bindings, BEFORE UPDATE: session_revoke_only now follows credential_verifier_normalize_v1
--     (one reads only revoked_at, the other writes only token_hash);
--   * whimwren_context_events, AFTER INSERT: search_text_v1 now follows currentness_direct_event_insert;
--   * whimwren_memories, BEFORE: m1_record_priority_sync now follows execution_intent_identity_immutable_v2 and
--     task_goal_delivery_guard_v1, and still precedes zz_record_content_changed_at_v1 (it writes only priority,
--     which neither of the first two reads); AFTER: audit_trigger, search_text_v1 and mtpe_intake_sync now follow
--     currentness_record_change, imprint_* and information_flow_*.
-- The moved triggers and the ones they now follow write different tables and none reads what another writes, so
-- the rows a statement leaves are the same; only which error is raised first, when two would raise, can differ.
-- tests/whimwren-b7-constraint-index-trigger-names-db.test.mjs holds the new order.
--
-- Locks: renaming a constraint or a trigger takes the table's ACCESS EXCLUSIVE lock until the transaction ends.
-- Every table concerned is locked first, in name order, so the file waits in one place; each attempt waits at most
-- 5 s, with 2 s between attempts, and after the fifth the error stands (as 20261224061000).
do $whimwren_b7_names$
declare
  v_tables regclass[];
  v_attempt int := 0;
  v_table regclass;
  r record;
  v_new text;
  v_constraints int := 0;
  v_indexes int := 0;
  v_triggers int := 0;
  v_long text[] := '{}';
  v_left text[];
begin
  perform set_config('lock_timeout', '5s', true);

  select coalesce(array_agg(t.oid::regclass order by t.relname), '{}') into v_tables
  from pg_catalog.pg_class t
  where t.relnamespace = 'public'::regnamespace and t.relkind in ('r', 'p') and t.relname like 'whimwren\_%'
    and (exists (select 1 from pg_catalog.pg_constraint c where c.conrelid = t.oid and c.conname like 'clued\_%')
      or exists (select 1 from pg_catalog.pg_index x join pg_catalog.pg_class i on i.oid = x.indexrelid
        where x.indrelid = t.oid and i.relname like 'clued\_%')
      or exists (select 1 from pg_catalog.pg_trigger g where g.tgrelid = t.oid and not g.tgisinternal
        and g.tgname like 'clued\_%'));
  if cardinality(v_tables) = 0 then
    raise notice 'whimwren_b7_names: nothing to rename';
    return;
  end if;

  loop
    v_attempt := v_attempt + 1;
    begin
      foreach v_table in array v_tables loop
        execute format('lock table %s in access exclusive mode', v_table);
      end loop;
      exit;
    exception when lock_not_available or deadlock_detected then
      if v_attempt >= 5 then raise; end if;
    end;
    perform pg_catalog.pg_sleep(2);
  end loop;

  -- 1. constraints (an owned index takes the new name with its constraint)
  for r in
    select c.conrelid::regclass tbl, t.relnamespace nsp, c.conname::text old_name, c.contype
    from pg_catalog.pg_constraint c join pg_catalog.pg_class t on t.oid = c.conrelid
    where c.conrelid = any(v_tables) and c.conname like 'clued\_%'
    order by t.relname, c.conname
  loop
    v_new := 'whimwren_' || substr(r.old_name, 7);
    if octet_length(v_new) > 63 then
      v_long := v_long || (r.tbl::text || ' constraint ' || r.old_name);
      continue;
    end if;
    if exists (select 1 from pg_catalog.pg_constraint c where c.conrelid = r.tbl and c.conname = v_new)
      or (r.contype in ('p', 'u', 'x')
        and exists (select 1 from pg_catalog.pg_class k where k.relnamespace = r.nsp and k.relname = v_new)) then
      raise exception 'whimwren_b7_names: % constraint % -> %: the new name is taken', r.tbl, r.old_name, v_new;
    end if;
    execute format('alter table %s rename constraint %I to %I', r.tbl, r.old_name, v_new);
    v_constraints := v_constraints + 1;
  end loop;

  -- 2. indexes no constraint owns
  for r in
    select x.indrelid::regclass tbl, i.relnamespace nsp, i.relnamespace::regnamespace::text nsp_name,
      i.relname::text old_name
    from pg_catalog.pg_index x join pg_catalog.pg_class i on i.oid = x.indexrelid
    where x.indrelid = any(v_tables) and i.relname like 'clued\_%'
      and not exists (select 1 from pg_catalog.pg_constraint c where c.conindid = x.indexrelid and c.conrelid = x.indrelid
        and c.contype in ('p', 'u', 'x'))
    order by i.relname
  loop
    v_new := 'whimwren_' || substr(r.old_name, 7);
    if octet_length(v_new) > 63 then
      v_long := v_long || (r.tbl::text || ' index ' || r.old_name);
      continue;
    end if;
    if exists (select 1 from pg_catalog.pg_class k where k.relnamespace = r.nsp and k.relname = v_new) then
      raise exception 'whimwren_b7_names: % index % -> %: the new name is taken', r.tbl, r.old_name, v_new;
    end if;
    execute format('alter index %I.%I rename to %I', r.nsp_name, r.old_name, v_new);
    v_indexes := v_indexes + 1;
  end loop;

  -- 3. triggers
  for r in
    select g.tgrelid::regclass tbl, g.tgname::text old_name
    from pg_catalog.pg_trigger g join pg_catalog.pg_class t on t.oid = g.tgrelid
    where g.tgrelid = any(v_tables) and not g.tgisinternal and g.tgname like 'clued\_%'
    order by t.relname, g.tgname
  loop
    v_new := 'whimwren_' || substr(r.old_name, 7);
    if octet_length(v_new) > 63 then
      v_long := v_long || (r.tbl::text || ' trigger ' || r.old_name);
      continue;
    end if;
    if exists (select 1 from pg_catalog.pg_trigger g where g.tgrelid = r.tbl and g.tgname = v_new) then
      raise exception 'whimwren_b7_names: % trigger % -> %: the new name is taken', r.tbl, r.old_name, v_new;
    end if;
    execute format('alter trigger %I on %s rename to %I', r.old_name, r.tbl, v_new);
    v_triggers := v_triggers + 1;
  end loop;

  -- 4. nothing but the over-long names is left
  select coalesce(array_agg(n order by n), '{}') into v_left from (
    select c.conrelid::regclass::text || ' constraint ' || c.conname n from pg_catalog.pg_constraint c
      where c.conrelid = any(v_tables) and c.conname like 'clued\_%'
    union all
    select x.indrelid::regclass::text || ' index ' || i.relname from pg_catalog.pg_index x
      join pg_catalog.pg_class i on i.oid = x.indexrelid
      where x.indrelid = any(v_tables) and i.relname like 'clued\_%'
        and not exists (select 1 from pg_catalog.pg_constraint c where c.conindid = x.indexrelid
          and c.conrelid = x.indrelid and c.contype in ('p', 'u', 'x'))
    union all
    select g.tgrelid::regclass::text || ' trigger ' || g.tgname from pg_catalog.pg_trigger g
      where g.tgrelid = any(v_tables) and not g.tgisinternal and g.tgname like 'clued\_%'
  ) s where not n = any(v_long);
  if cardinality(v_left) > 0 then
    raise exception 'whimwren_b7_names: still named clued_: %', array_to_string(v_left, ', ');
  end if;

  raise notice 'whimwren_b7_names: % tables, % constraints, % indexes, % triggers renamed; left (new name over 63 bytes): %',
    cardinality(v_tables), v_constraints, v_indexes, v_triggers,
    case when cardinality(v_long) = 0 then 'none' else array_to_string(v_long, ', ') end;
end
$whimwren_b7_names$;
