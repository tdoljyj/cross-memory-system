-- Old brand strings that only the database itself writes and reads get the new brand:
--   * advisory lock keys (every function that takes one of these locks changes in this one transaction);
--   * prefixes of the one-time confirmation, invitation and node tokens it issues. A token is found by its
--     verifier and not by its prefix, so one issued before this file still works. The one format check
--     (storage demand proof) takes both spellings;
--   * labels it writes: headless binding client and audience, the storage door of a work claim refusal, the
--     external id of an independent CI check, the canonical store, the basis of an audit read, created_by_*;
--   * tool names in the hints it returns, and comments inside function bodies.
-- public.whimwren_oauth_call takes each tool under its whimwren_ name as well as the clued_ one, so the Worker can
-- send the new name. The Worker sends it from this release on: undo the Worker before undoing this file.
--
-- Not here, because stored digests, stored rows, installed CI nodes or live sign-ins depend on them: hash salts,
-- integration identity ids, CI protocol ids, context policy documents, disclosure texts, the gateway role names.
--
-- What it saves: old and new definition of each changed function (kind istr_function) in
-- whimwren_private.b8_fn14_backup_v1, for the rollback file. A second run changes nothing.
set local lock_timeout = '5s';
set local search_path = public, extensions;

do $$
declare
  r record;
  rule text[];
  body text;
  patched text;
  rules constant text[] := array[
    array['''clued-(work-claim|work-claim-ci|currentness-user|binding-role|context-policy|context-manifest|evidence-withdrawal|agent-message|checkpoint):''', '''whimwren-\1:'''],
    array['''clued-ci-flaky-quarantine''', '''whimwren-ci-flaky-quarantine'''],
    array['''clued\.all-contexts-writer\.v2:''', '''whimwren.all-contexts-writer.v2:'''],
    array['''clued_(brl|brh|ci|hbc|wcm|wce|cft|cpt|cwt|inv|srp|rfo|oaa)_''(\s*\|\|)', '''whimwren_\1_''\2'],
    array['''\^clued_srp_', '''^(?:clued|whimwren)_srp_'],
    array['''clued-headless''', '''whimwren-headless'''],
    array['''clued:(headless|ci-heartbeat)''', '''whimwren:\1'''],
    array['''clued-storage''', '''whimwren-storage'''],
    array['''clued-ci:''', '''whimwren-ci:'''],
    array['(''|`)clued-cloud/supabase(''|`)', '\1whimwren-cloud/supabase\2'],
    array['server_observes_only_writes_that_reached_clued', 'server_observes_only_writes_that_reached_whimwren'],
    array['GitHub 环境 clued-admission', 'GitHub 环境 whimwren-admission'],
    array['when ''clued_([a-z0-9_]+)'' then return public\.whimwren_', 'when ''whimwren_\1'',''clued_\1'' then return public.whimwren_'],
    array['call clued_mtpe_owner_pin\M', 'call whimwren_mtpe_owner_pin'],
    array['(''tool''|''required_next''),''clued_(context|event_carrier_transition|session_reconcile)''', '\1,''whimwren_\2'''],
    array['`clued_read_log`', '`whimwren_read_log`'],
    array['(--[^\n]*)\mclued_audit_receipts_', '\1whimwren_audit_receipts_'],
    array['(--[^\n]*)\mClued\M', '\1Whimwren']
  ];
begin
  if pg_catalog.to_regnamespace('whim' || 'wren_private') is null then
    return;
  end if;
  perform pg_catalog.set_config('search_path', '', true);

  for r in
    select p.oid, p.oid::pg_catalog.regprocedure::text sig, p.proname
      from pg_catalog.pg_proc p
      join pg_catalog.pg_namespace s on s.oid = p.pronamespace
     where s.nspname in ('public', 'whimwren_private')
       and p.prokind = 'f'
       and p.prosrc ~* 'clued'
       -- Two one-time imports of the first records: history, never called again.
       and p.proname not in ('reconcile_approved_legacy_continuity_once_v1', 'm1_migrate_current_legacy_records')
     order by 2
  loop
    body := pg_catalog.pg_get_functiondef(r.oid);
    patched := body;
    foreach rule slice 1 in array rules loop
      patched := pg_catalog.regexp_replace(patched, rule[1], rule[2], 'g');
    end loop;
    -- A root confirmation prepared up to 60 seconds before this file carries the old key: that comparison takes both.
    if patched !~ '''created_by_whimwren''' then
      patched := pg_catalog.replace(patched, '''created_by_clued''', '''created_by_whimwren''');
      patched := pg_catalog.replace(patched,
        'm.authority_result=jsonb_build_object(''native_owner_confirmed'',true,''created_by_whimwren'',true)',
        'm.authority_result in (jsonb_build_object(''native_owner_confirmed'',true,''created_by_whimwren'',true),'
          || 'jsonb_build_object(''native_owner_confirmed'',true,''created_by_clued'',true))');
    end if;
    continue when patched = body;
    execute patched;
    insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value, new_value)
    values ('istr_function', r.sig, pg_catalog.to_jsonb(body),
            pg_catalog.to_jsonb(pg_catalog.pg_get_functiondef(r.oid)))
    on conflict do nothing;
  end loop;

  -- One lock key under two spellings would be two locks.
  for r in
    select p.oid::pg_catalog.regprocedure::text sig
      from pg_catalog.pg_proc p
      join pg_catalog.pg_namespace s on s.oid = p.pronamespace
     where s.nspname in ('public', 'whimwren_private')
       and p.prosrc ~ 'advisory|hashtextextended'
       and p.prosrc ~ 'clued(-[a-z-]+:|-ci-flaky|\.all-contexts)'
  loop
    raise exception 'whimwren_istr_lock_left: %', r.sig;
  end loop;

  perform pg_catalog.set_config('search_path', 'public, extensions', true);
end
$$;

-- Nobody reads the value and production holds no row.
alter table if exists whimwren_private.ci_jobs_v1 alter column contract_version set default 'whimwren.ci-job.v1';

notify pgrst, 'reload schema';
