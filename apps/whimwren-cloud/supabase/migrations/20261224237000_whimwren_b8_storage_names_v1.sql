-- Whimwren rename B8, storage slice (task 5e41c769): storage profiles, file registrations and onboarding use the new
-- names, and read access left open on revoked connections is closed.
--
-- Owner approval 2026-12-24 21:21 (UTC+8). Drive itself is not touched: folder names in Drive (and the display names
-- and physical paths copied from them) stay as they are. History (storage jobs, committed mutations, receipts, old
-- transition manifests) is not touched either.
--
--  * Three functions stop writing or reserving /clued-cloud/: onboarding registers /whimwren-cloud/google-drive/<ID>,
--    the Host profile_register refuses /whimwren-cloud(/...), the connection list hides a /whimwren-cloud/google-drive/
--    root. After the row updates below no profile or registration uses /clued-cloud/ any more.
--  * Profiles: managed_root /clued-cloud/... -> /whimwren-cloud/..., profile_version clued.storage-onboard/1 ->
--    whimwren.storage-onboard/1, cloud_runtime.contract clued.storage-cloud-runtime/1 -> whimwren.storage-cloud-runtime/1.
--    Readers compare the contract through storage_contract_id_v1, so both spellings already read the same.
--  * File registrations: path /clued-cloud/... -> /whimwren-cloud/... (same profiles).
--  * Read access still active on a connection that was revoked earlier is revoked, each with its own receipt. The
--    disclosure version on those rows is history and stays.
--
-- A storage policy's scope digest covers managed_root and the registered paths. Only policies on profiles whose paths
-- change could move; the final check requires every active policy to match exactly as it did before.
--
-- Rows are chosen by these conditions, not by count. Old values (and the three old function definitions) are kept in
-- whimwren_private.b8_storage_backup_v1 for a rollback migration. Functions are patched as in 20261224236000: only from
-- the exact body production held on 2026-12-24 (md5 of prosrc), every anchor the stated number of times, and the
-- result must have the stated md5. A body that already has the result md5 is skipped, so the file can run again.
set local lock_timeout = '5s';
set local search_path = public, extensions;

-- Writers wait for this transaction, so no new row is written with the old names in between.
lock table whimwren_private.resource_center_profiles_v1, whimwren_private.resource_center_artifacts_v1,
  whimwren_private.storage_read_access_v1, whimwren_private.storage_account_policies_v2 in share row exclusive mode;

create table if not exists whimwren_private.b8_storage_backup_v1(
  kind text not null, row_key text not null, old_value jsonb not null, new_value jsonb,
  saved_at timestamptz not null default now(), primary key (kind, row_key));
revoke all on whimwren_private.b8_storage_backup_v1 from public, anon, authenticated, service_role;

-- Active policies and whether each matched before.
create temp table b8s_policy on commit drop as
  select ap.id, ap.scope_digest = whimwren_private.storage_policy_scope_digest_v3(ap.connection_id, ap.scope_contract, ap.actions) matched
    from whimwren_private.storage_account_policies_v2 ap where ap.state = 'active';

create or replace function pg_temp.b8s_patch(sig text, from_md5 text, to_md5 text, edits text[]) returns void
language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure); cur text; i integer := 1;
  -- Under the old names (a test database before the rename expand) the production md5 cannot match; there only the
  -- exact anchor counts guard the edit.
  legacy boolean := to_regnamespace('whimwren' || '_private') is null;
begin
  select md5(prosrc) into cur from pg_proc where oid = sig::regprocedure;
  if not legacy and cur = to_md5 then return; end if;
  if legacy and position(edits[1] in body) = 0 and position(edits[2] in body) > 0 then return; end if;
  if not legacy and cur <> from_md5 then
    -- Applied already and changed again by a later file (a rerun of the chain): no anchor left, every replacement there.
    while i <= cardinality(edits) loop
      if position(edits[i] in body) > 0 or position(edits[i + 1] in body) = 0 then
        raise exception 'whimwren_b8s_body_changed: %', sig;
      end if;
      i := i + 3;
    end loop;
    return;
  end if;
  insert into whimwren_private.b8_storage_backup_v1(kind, row_key, old_value)
    values ('function', sig, to_jsonb(body)) on conflict do nothing;
  while i <= cardinality(edits) loop
    if (length(body) - length(replace(body, edits[i], ''))) <> length(edits[i]) * edits[i + 2]::integer then
      raise exception 'whimwren_b8s_anchor_mismatch: % / %', sig, left(edits[i], 80);
    end if;
    body := replace(body, edits[i], edits[i + 1]);
    i := i + 3;
  end loop;
  execute body;
  select md5(prosrc) into cur from pg_proc where oid = sig::regprocedure;
  if not legacy and cur <> to_md5 then raise exception 'whimwren_b8s_result_mismatch: % %', sig, cur; end if;
end $fn$;

select pg_temp.b8s_patch(
  $p$whimwren_private.storage_onboard_activate_v1(uuid,whimwren_private.storage_onboard_attempts_v1,whimwren_private.storage_oauth_apps_v1,jsonb)$p$,
  'f82b8b306adedfd23cd56e12ae32ce7a', '46448fc346a3f241ab2159babcbbf3bb', array[
  $p$managed:='/clued-cloud/google-drive/'||root;$p$, $p$managed:='/whimwren-cloud/google-drive/'||root;$p$, '1']);
select pg_temp.b8s_patch($p$public.whimwren_resource_center_admin_v1(uuid,jsonb)$p$,
  '88123ac4fc53196f2250412b4893c687', 'b0723e7667b5e9c578edb23b6cf0d6da', array[
  $p$if lower(coalesce(v_root,''))='/clued-cloud' or lower(left(coalesce(v_root,''),13))='/clued-cloud/' then$p$,
  $p$if lower(coalesce(v_root,''))='/whimwren-cloud' or lower(left(coalesce(v_root,''),16))='/whimwren-cloud/' then$p$, '1']);
select pg_temp.b8s_patch($p$public.whimwren_storage_connections_v1(text)$p$,
  '8b6b3b8a607e138b9545b46dce855596', '73e5395b2d2e5793db0c9cf785ba210d', array[
  $p$p.managed_root ~ '^/clued-cloud/google-drive/[A-Za-z0-9_-]+/?$'$p$,
  $p$p.managed_root ~ '^/whimwren-cloud/google-drive/[A-Za-z0-9_-]+/?$'$p$, '1']);

-- Profiles.
insert into whimwren_private.b8_storage_backup_v1(kind, row_key, old_value)
  select 'profile', p.id::text, jsonb_build_object('managed_root', p.managed_root, 'profile_version', p.profile_version,
           'cloud_runtime', p.cloud_runtime)
    from whimwren_private.resource_center_profiles_v1 p
   where p.managed_root like '/clued-cloud/%' or p.profile_version = 'clued.storage-onboard/1'
      or p.cloud_runtime->>'contract' = 'clued.storage-cloud-runtime/1'
  on conflict do nothing;
update whimwren_private.resource_center_profiles_v1 p set
    managed_root = case when p.managed_root like '/clued-cloud/%'
      then '/whimwren-cloud/' || substr(p.managed_root, length('/clued-cloud/') + 1) else p.managed_root end,
    profile_version = case when p.profile_version = 'clued.storage-onboard/1'
      then 'whimwren.storage-onboard/1' else p.profile_version end,
    cloud_runtime = case when p.cloud_runtime->>'contract' = 'clued.storage-cloud-runtime/1'
      then jsonb_set(p.cloud_runtime, '{contract}', '"whimwren.storage-cloud-runtime/1"') else p.cloud_runtime end
  where p.managed_root like '/clued-cloud/%' or p.profile_version = 'clued.storage-onboard/1'
     or p.cloud_runtime->>'contract' = 'clued.storage-cloud-runtime/1';

-- File registrations.
insert into whimwren_private.b8_storage_backup_v1(kind, row_key, old_value)
  select 'artifact', a.id::text, to_jsonb(a.path)
    from whimwren_private.resource_center_artifacts_v1 a where a.path like '/clued-cloud/%'
  on conflict do nothing;
update whimwren_private.resource_center_artifacts_v1 a
   set path = '/whimwren-cloud/' || substr(a.path, length('/clued-cloud/') + 1)
 where a.path like '/clued-cloud/%';

-- Read access left active on a revoked connection.
do $read_access$
declare r record; v_receipt uuid;
begin
  for r in
    select ra.id, ra.owner_id, ra.connection_id, ra.disclosure_version
      from whimwren_private.storage_read_access_v1 ra
      join whimwren_private.storage_connections_v1 c on c.id = ra.connection_id
     where ra.state = 'active' and ra.revoked_at is null and ra.disclosure_version like 'clued.%'
       and (c.state = 'revoked' or c.revoked_at is not null)
     order by ra.owner_id, ra.id for update of ra
  loop
    insert into whimwren_private.b8_storage_backup_v1(kind, row_key, old_value)
      values ('read_access', r.id::text, jsonb_build_object('state', 'active')) on conflict do nothing;
    insert into public.whimwren_audit_receipts(user_id, binding_id, context_key, operation, object_type, object_id, metadata)
      values (r.owner_id, null, 'global', 'storage_read_access_revoke', 'storage_read_access', r.id::text,
        jsonb_build_object('receipt_kind', 'STORAGE_READ_ACCESS_CHANGE', 'principal', 'migration',
          'input', jsonb_build_object('connection_id', r.connection_id, 'reason', 'connection_already_revoked')))
      returning id into v_receipt;
    update whimwren_private.storage_read_access_v1
       set state = 'revoked', revoked_at = clock_timestamp(), revocation_receipt_id = v_receipt
     where id = r.id;
  end loop;
end $read_access$;

update whimwren_private.b8_storage_backup_v1 k set new_value = case k.kind
    when 'profile' then (select jsonb_build_object('managed_root', p.managed_root, 'profile_version', p.profile_version,
                           'cloud_runtime', p.cloud_runtime)
                          from whimwren_private.resource_center_profiles_v1 p where p.id::text = k.row_key)
    when 'artifact' then (select to_jsonb(a.path) from whimwren_private.resource_center_artifacts_v1 a where a.id::text = k.row_key)
    when 'read_access' then (select jsonb_build_object('state', ra.state, 'revocation_receipt_id', ra.revocation_receipt_id)
                              from whimwren_private.storage_read_access_v1 ra where ra.id::text = k.row_key)
    when 'function' then (select to_jsonb(pg_get_functiondef(k.row_key::regprocedure))) end
  where k.new_value is null;

do $check$
declare n integer;
begin
  if exists (select 1 from whimwren_private.resource_center_profiles_v1 p
      where p.managed_root like '/clued-cloud/%' or p.profile_version = 'clued.storage-onboard/1'
         or p.cloud_runtime->>'contract' = 'clued.storage-cloud-runtime/1') then
    raise exception 'whimwren_b8s_profile_old_name_left';
  end if;
  if exists (select 1 from whimwren_private.resource_center_artifacts_v1 a where a.path like '/clued-cloud/%') then
    raise exception 'whimwren_b8s_artifact_old_path_left';
  end if;
  if exists (select 1 from whimwren_private.storage_read_access_v1 ra
      join whimwren_private.storage_connections_v1 c on c.id = ra.connection_id
      where ra.state = 'active' and ra.disclosure_version like 'clued.%' and (c.state = 'revoked' or c.revoked_at is not null)) then
    raise exception 'whimwren_b8s_read_access_left_open';
  end if;
  select count(*) into n from b8s_policy b join whimwren_private.storage_account_policies_v2 ap on ap.id = b.id
   where (ap.scope_digest = whimwren_private.storage_policy_scope_digest_v3(ap.connection_id, ap.scope_contract, ap.actions))
         is distinct from b.matched;
  if n > 0 then raise exception 'whimwren_b8s_policy_scope_changed: %', n; end if;
  if exists (select 1 from pg_catalog.pg_proc p
      where p.proname in ('storage_onboard_activate_v1', 'whimwren' || '_resource_center_admin_v1',
                          'whimwren' || '_storage_connections_v1')
        and position('clued-cloud' in p.prosrc) > 0) then
    raise exception 'whimwren_b8s_old_root_left';
  end if;
end $check$;

notify pgrst, 'reload schema';
