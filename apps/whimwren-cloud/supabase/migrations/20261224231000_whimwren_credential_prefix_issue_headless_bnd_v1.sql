-- 489152fa B8-J: headless Binding tokens are issued with the new prefix.
--
-- 20261219020000 switched the other issued prefixes and kept the headless
-- Binding issuance on 'clued_bnd_' while resident CI nodes still ran code that
-- pins the old prefix. No resident node service runs any more, and every
-- live check (Worker credential-prefix.ts and the database rules of
-- 20261219000000) accepts both prefixes, so the last old issuer switches here.
-- Tokens issued before this migration keep working until they expire, are
-- rotated or are revoked; no stored row is touched.
-- Not switched here: the node-side 'clued_hbt_' heartbeat prefix (B7).
--
-- Same method and guards as 20261219020000: directory driven, only the exact
-- issuing literal changes, owner, settings and grants stay. The new prefix is
-- written split ('whimwren' || '_bnd_') because it is a credential literal and
-- the legacy-name test client must not translate it.
do $credential_prefix_issue_headless_bnd$
declare
  v_schemas text[] := array[
    'public', 'clued_private', 'whimwren_private',
    'clued_storage_source', 'whimwren_storage_source',
    'clued_watchdog', 'whimwren_watchdog'
  ];
  v_old_lit text := '''' || 'clued' || '_bnd_' || '''';
  v_new_lit text := '''' || 'whimwren' || '_bnd_' || '''';
  v_old_pat text := v_old_lit || '\s*\|\|';
  v_new_pat text := v_new_lit || '\s*\|\|';
  r record;
  v_def text;
  v_next text;
  v_all int;
  v_matched int;
  v_before int;
  v_hits int := 0;
  v_left bigint;
  v_seen bigint;
begin
  perform set_config('lock_timeout', '30s', true);
  perform set_config('statement_timeout', '600s', true);
  -- the bodies are not validated again: only a literal inside the text changes
  perform set_config('check_function_bodies', 'off', true);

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
      raise exception 'credential_prefix_issue_bnd_not_owner:%', r.proname;
    end if;
    -- every old literal in this body must be the issuing literal
    v_all := (length(v_def) - length(replace(v_def, v_old_lit, ''))) / length(v_old_lit);
    v_matched := regexp_count(v_def, v_old_pat);
    if v_all <> v_matched then
      raise exception 'credential_prefix_issue_bnd_not_an_issue_literal:%:%/%', r.proname, v_matched, v_all;
    end if;
    v_before := regexp_count(v_def, v_new_pat);
    v_next := replace(v_def, v_old_lit, v_new_lit);
    if regexp_count(v_next, v_new_pat) <> v_before + v_matched then
      raise exception 'credential_prefix_issue_bnd_count_mismatch:%', r.proname;
    end if;
    execute v_next;
    v_hits := v_hits + 1;
  end loop;
  if v_hits = 0 then
    raise exception 'credential_prefix_issue_bnd_no_match';
  end if;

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
    raise exception 'credential_prefix_issue_bnd_old_literal_left:%', v_left;
  end if;
  if v_seen = 0 then
    raise exception 'credential_prefix_issue_bnd_new_literal_missing';
  end if;
  raise notice '%', 'whimwren' || '_credential_prefix_issue_headless_bnd_v1: rebuilt ' || v_hits || ' function bodies';
end
$credential_prefix_issue_headless_bnd$;
