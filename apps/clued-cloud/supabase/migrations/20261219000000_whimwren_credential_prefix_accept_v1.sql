-- 489152fa B6 PR-3a (task 738ae4ea): credential prefixes, acceptance only.
--
-- The database keeps issuing the old prefixes in this release. What changes is
-- that the two format checks on agent credentials accept both the old `clued_`
-- prefix and the new `whimwren_` prefix, so PR-3b can switch issuance without
-- a window where a freshly issued token is refused:
--   * session tokens: '^clued_ses_[0-9a-f]{64}$' becomes
--     '^(?:clued|whimwren)_ses_[0-9a-f]{64}$';
--   * work-claim lease / handover keys: '^clued_lk_[0-9a-f]{64}$' becomes
--     '^(?:clued|whimwren)_lk_[0-9a-f]{64}$'.
-- Nothing else in a function body changes: no issuance literal, no signature,
-- no owner, no setting, no grant (replacing a function in place keeps the ACL).
-- Binding tokens carry no prefix check in the database and are not touched.
--
-- The work is directory driven, not a list of function names: every function
-- in the application schemas is read with pg_get_functiondef and rebuilt only
-- when its text carries one of the old check literals, so a function an earlier
-- migration redefined is covered without editing this file.
--
-- Guards (a silent mismatch must fail the migration, never pass):
--   * each check literal must hit at least one function, else raise exception;
--   * at the end no live function may still carry a single-prefix check for ses
--     or lk, and both prefixes must be present for each.
do $credential_prefix_accept$
declare
  v_schemas text[] := array[
    'public', 'clued_private', 'whimwren_private',
    'clued_storage_source', 'whimwren_storage_source',
    'clued_watchdog', 'whimwren_watchdog'
  ];
  -- the check regexes without their SQL quotes, old first
  v_old_re text[] := array['^clued_ses_[0-9a-f]{64}$', '^clued_lk_[0-9a-f]{64}$'];
  v_new_re text[] := array['^(?:clued|whimwren)_ses_[0-9a-f]{64}$', '^(?:clued|whimwren)_lk_[0-9a-f]{64}$'];
  v_i int;
  r record;
  v_def text;
  v_next text;
  v_old_lit text;
  v_new_lit text;
  v_hits int;
  v_rebuilt int := 0;
  v_left bigint;
  v_seen bigint;
begin
  perform set_config('lock_timeout', '30s', true);
  perform set_config('statement_timeout', '600s', true);
  -- the bodies are not validated again: only a literal inside the text changes
  perform set_config('check_function_bodies', 'off', true);

  for v_i in 1 .. array_length(v_old_re, 1) loop
    v_old_lit := '''' || v_old_re[v_i] || '''';
    v_new_lit := '''' || v_new_re[v_i] || '''';
    v_hits := 0;
    for r in
      select p.oid, p.proowner, p.proname
      from pg_proc p
      where p.pronamespace in (select oid from pg_namespace where nspname = any (v_schemas))
        and p.prokind in ('f', 'p')
        and not exists (
          select 1 from pg_depend d
          where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
      order by p.oid
    loop
      v_def := pg_get_functiondef(r.oid);
      continue when position(v_old_lit in v_def) = 0;
      if r.proowner <> (select oid from pg_roles where rolname = current_user) then
        raise exception 'credential_prefix_accept_not_owner:%:%', r.proname, v_old_re[v_i];
      end if;
      v_next := replace(v_def, v_old_lit, v_new_lit);
      if v_next = v_def then
        raise exception 'credential_prefix_accept_no_change:%', r.proname;
      end if;
      execute v_next;
      v_hits := v_hits + 1;
      v_rebuilt := v_rebuilt + 1;
    end loop;
    if v_hits = 0 then
      raise exception 'credential_prefix_accept_no_match:%', v_old_re[v_i];
    end if;
  end loop;

  -- No live function may keep a single-prefix check, and each accept check
  -- must actually be in place.
  for v_i in 1 .. array_length(v_old_re, 1) loop
    v_old_lit := '''' || v_old_re[v_i] || '''';
    v_new_lit := '''' || v_new_re[v_i] || '''';
    select
      count(*) filter (where position(v_old_lit in d.def) > 0),
      count(*) filter (where position(v_new_lit in d.def) > 0)
    into v_left, v_seen
    from (
      select pg_get_functiondef(p.oid) as def
      from pg_proc p
      where p.pronamespace in (select oid from pg_namespace where nspname = any (v_schemas))
        and p.prokind in ('f', 'p')
        and not exists (
          select 1 from pg_depend d
          where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
    ) d;
    if v_left > 0 then
      raise exception 'credential_prefix_accept_single_prefix_left:%:%', v_old_re[v_i], v_left;
    end if;
    if v_seen = 0 then
      raise exception 'credential_prefix_accept_new_check_missing:%', v_new_re[v_i];
    end if;
  end loop;

  raise notice 'whimwren_credential_prefix_accept_v1: rebuilt % function bodies', v_rebuilt;
end
$credential_prefix_accept$;
