-- 489152fa B6 PR-3b (+ PR-3c): credential prefixes, issuance switched.
--
-- PR-3a (20261219000000) made every check accept both the old `clued_` prefix
-- and the new `whimwren_` prefix. This migration switches what the database
-- issues, so a fresh credential carries the new prefix while the old one keeps
-- working until B8:
--   * agent session tokens:   'clued_ses_'||  -> 'whimwren_ses_'||
--   * work-claim lease keys:  'clued_lk_'||   -> 'whimwren_lk_'||
--   * P5 session tokens:      'clued_p5s_'||  -> 'whimwren_p5s_'||
--   * one-time short commands (PR-3c, here because they live in the same
--     directory scan): 'clued_wch_', 'clued_ogr_', 'clued_apc_'.
--     'clued_oaa_' is not switched: its issuing function was replaced by
--     20261013023000 and no live function issues it any more (the guard below
--     proved it: credential_prefix_issue_no_match:oaa).
--
-- Not switched here, deliberately:
--   * 'clued_bnd_' (headless binding issuance): the token can reach CI nodes,
--     whose code still pins the old prefix; it moves with B7.
--   * 'clued_inv_', 'clued_cft_', 'clued_cpt_', 'clued_cwt_', 'clued_wce_',
--     'clued_wcm_', 'clued_srp_': a consumer outside this change set pins the
--     old prefix (the projects page for inv, the demand-refresh Worker check
--     for srp, and existing assertions for the rest); they move in B8.
--   * node-side 'clued_ci_', 'clued_hbt_', 'clued_hbc_', 'clued_brl_',
--     'clued_brh_', 'clued_rfo_': B7.
-- Only the exact issuing literal changes: no signature, owner, setting or
-- grant is touched (replacing a function in place keeps the ACL).
--
-- Directory driven, not a function list: every live function in the
-- application schemas is read with pg_get_functiondef and rebuilt only when
-- its text carries one of these issuing literals.
--
-- Guards (a silent mismatch must fail the migration, never pass):
--   * every occurrence of `'clued_<prefix>_'` in a rewritten function must be
--     the issuing literal, i.e. followed by `||`; anything else raises;
--   * each prefix must hit at least one function, else raise exception;
--   * at the end no live function may still hold a `'clued_<prefix>_'` literal
--     and each prefix must be present as `'whimwren_<prefix>_'||`;
--   * 'clued_bnd_' must still be issued and 'whimwren_bnd_' must not be
--     issued by the database (headless bnd stays old until B7).
do $credential_prefix_issue$
declare
  v_schemas text[] := array[
    'public', 'clued_private', 'whimwren_private',
    'clued_storage_source', 'whimwren_storage_source',
    'clued_watchdog', 'whimwren_watchdog'
  ];
  -- the prefix directory: every `'clued_<prefix>_'||` literal switches here
  v_prefix text[] := array['ses', 'lk', 'p5s', 'wch', 'ogr', 'apc'];
  v_i int;
  r record;
  v_def text;
  v_next text;
  v_old_lit text;
  v_new_lit text;
  v_old_pat text;
  v_new_pat text;
  v_hits int;
  v_rebuilt int := 0;
  v_all int;
  v_matched bigint;
  v_left bigint;
  v_seen bigint;
begin
  perform set_config('lock_timeout', '30s', true);
  perform set_config('statement_timeout', '600s', true);
  -- the bodies are not validated again: only a literal inside the text changes
  perform set_config('check_function_bodies', 'off', true);

  for v_i in 1 .. array_length(v_prefix, 1) loop
    v_old_lit := '''' || 'clued_' || v_prefix[v_i] || '_' || '''';
    v_new_lit := '''' || 'whimwren_' || v_prefix[v_i] || '_' || '''';
    -- `'clued_x_'` followed (ignoring spaces) by `||`: the only form switched
    v_old_pat := v_old_lit || '\s*\|\|';
    v_new_pat := v_new_lit || '\s*\|\|';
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
        raise exception 'credential_prefix_issue_not_owner:%:%', r.proname, v_prefix[v_i];
      end if;
      -- every `'clued_x_'` in this body must be the issuing literal
      v_all := (length(v_def) - length(replace(v_def, v_old_lit, ''))) / length(v_old_lit);
      v_matched := regexp_count(v_def, v_old_pat);
      if v_all <> v_matched then
        raise exception 'credential_prefix_issue_not_an_issue_literal:%:%:%/%',
          r.proname, v_prefix[v_i], v_matched, v_all;
      end if;
      v_next := replace(v_def, v_old_lit, v_new_lit);
      if v_next = v_def or regexp_count(v_next, v_old_pat) <> 0 then
        raise exception 'credential_prefix_issue_no_change:%:%', r.proname, v_prefix[v_i];
      end if;
      if regexp_count(v_next, v_new_pat) <> v_matched then
        raise exception 'credential_prefix_issue_count_mismatch:%:%', r.proname, v_prefix[v_i];
      end if;
      execute v_next;
      v_hits := v_hits + 1;
      v_rebuilt := v_rebuilt + 1;
    end loop;
    if v_hits = 0 then
      raise exception 'credential_prefix_issue_no_match:%', v_prefix[v_i];
    end if;
  end loop;

  -- No live function may keep an old issuing literal, and every prefix must be
  -- issued under the new one.
  for v_i in 1 .. array_length(v_prefix, 1) loop
    v_old_lit := '''' || 'clued_' || v_prefix[v_i] || '_' || '''';
    v_new_lit := '''' || 'whimwren_' || v_prefix[v_i] || '_' || '''';
    v_old_pat := v_old_lit || '\s*\|\|';
    v_new_pat := v_new_lit || '\s*\|\|';
    select
      count(*) filter (where position(v_old_lit in d.def) > 0),
      count(*) filter (where regexp_count(d.def, v_new_pat) > 0)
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
      raise exception 'credential_prefix_issue_old_literal_left:%:%', v_prefix[v_i], v_left;
    end if;
    if v_seen = 0 then
      raise exception 'credential_prefix_issue_new_literal_missing:%', v_prefix[v_i];
    end if;
  end loop;

  -- Headless binding issuance stays on the old prefix until the node side
  -- accepts both (B7): assert the database neither dropped nor renamed it.
  select
    count(*) filter (where position('''clued_bnd_''' in d.def) > 0),
    count(*) filter (where position('''whimwren_bnd_''' in d.def) > 0)
  into v_seen, v_left
  from (
    select pg_get_functiondef(p.oid) as def
    from pg_proc p
    where p.pronamespace in (select oid from pg_namespace where nspname = any (v_schemas))
      and p.prokind in ('f', 'p')
      and not exists (
        select 1 from pg_depend d
        where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
  ) d;
  if v_seen = 0 then
    raise exception 'credential_prefix_issue_headless_bnd_missing';
  end if;
  if v_left > 0 then
    raise exception 'credential_prefix_issue_headless_bnd_switched:%', v_left;
  end if;

  raise notice 'whimwren_credential_prefix_issue_v1: rebuilt % function bodies', v_rebuilt;
end
$credential_prefix_issue$;
