-- Whimwren rename B8: the owner-notify wake address moves to whimwren.com, and what is left of the old sign-in
-- addresses (clued.pixelgrav.com, kooyumi.pixelgrav.com) is marked revoked. Nothing is deleted.
--
-- Owner rule 2026-12-24 22:01 (UTC+8): reversible renames are done without a separate ask; old values are kept for a
-- rollback. History is not touched.
--
--  * owner_notify_wake_url_v1: the one row still names https://clued.pixelgrav.com/api/owner-notify/wake. The Worker
--    hands in WHIMWREN_OWNER_NOTIFY_WAKE_URL on every due tick and that already says whimwren.com, so this only sets
--    the row ahead of that tick. Only that exact old value is changed.
--  * authorization_issuers_v12: the two issuers for the old hosts are still open (revoked_at null). Worker sign-in has
--    used only the whimwren.com slot since the issuer cut-over, and no authorization on the old hosts is still valid.
--    They get revoked_at. Storage policy, read and history checks all require an unrevoked issuer, so this also
--    closes the three /mcp client registrations made under them; those rows and their capabilities are immutable and
--    stay as they are.
--  * storage_oauth_apps_v1: the old Google callback row was revoked on 2026-09-27 and is only backed up here.
--
-- Rows are chosen by these conditions, not by count. Old values are kept in whimwren_private.b8_fn14_backup_v1 (the B8
-- backup table from 20261224236000), under kinds starting b8o_, for a rollback migration (set wake_url and revoked_at
-- back from old_value). The file can run again.
set local lock_timeout = '5s';
set local search_path = public, extensions;

do $b8o$
begin
  -- A test database still under the old schema names has none of these rows to move.
  if to_regclass('whimwren_private.owner_notify_wake_url_v1') is null
     or to_regclass('whimwren_private.b8_fn14_backup_v1') is null then return; end if;

  lock table whimwren_private.owner_notify_wake_url_v1, whimwren_private.authorization_issuers_v12,
    whimwren_private.storage_oauth_apps_v1 in share row exclusive mode;

  -- Wake address.
  insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value, new_value)
    select 'b8o_wake_url', 'owner_notify_wake_url_v1', to_jsonb(w),
           jsonb_build_object('wake_url', 'https://whimwren.com/api/owner-notify/wake')
      from whimwren_private.owner_notify_wake_url_v1 w
     where w.id and w.wake_url = 'https://clued.pixelgrav.com/api/owner-notify/wake'
  on conflict (kind, row_key) do nothing;
  update whimwren_private.owner_notify_wake_url_v1
     set wake_url = 'https://whimwren.com/api/owner-notify/wake', updated_at = clock_timestamp()
   where id and wake_url = 'https://clued.pixelgrav.com/api/owner-notify/wake';

  -- Old sign-in issuers. No authorization on them may still be valid; if one is, stop and look first.
  if exists (
    select 1 from whimwren_private.authorizations_v12 a
     where a.resource ~ '^https://(clued|kooyumi)\.pixelgrav\.com(/|$)'
       and a.revoked_at is null and (a.expires_at is null or a.expires_at > now())) then
    raise exception 'whimwren_b8o_old_issuer_still_used';
  end if;
  insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value, new_value)
    select 'b8o_authorization_issuer', i.token_hash, to_jsonb(i), jsonb_build_object('revoked', true)
      from whimwren_private.authorization_issuers_v12 i
     where i.resource ~ '^https://(clued|kooyumi)\.pixelgrav\.com(/|$)' and i.revoked_at is null
  on conflict (kind, row_key) do nothing;
  update whimwren_private.authorization_issuers_v12
     set revoked_at = clock_timestamp()
   where resource ~ '^https://(clued|kooyumi)\.pixelgrav\.com(/|$)' and revoked_at is null;

  -- Old Google callback: already revoked, backed up only.
  insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
    select 'b8o_storage_oauth_app', a.issuer_hash, to_jsonb(a)
      from whimwren_private.storage_oauth_apps_v1 a
     where a.redirect_uri ~ '^https://(clued|kooyumi)\.pixelgrav\.com/'
  on conflict (kind, row_key) do nothing;
  if exists (select 1 from whimwren_private.storage_oauth_apps_v1
              where redirect_uri ~ '^https://(clued|kooyumi)\.pixelgrav\.com/' and revoked_at is null) then
    raise exception 'whimwren_b8o_old_google_callback_open';
  end if;

  -- Nothing under the old hosts is left open.
  if exists (select 1 from whimwren_private.owner_notify_wake_url_v1 where wake_url ~ 'pixelgrav')
     or exists (select 1 from whimwren_private.authorization_issuers_v12
                 where resource ~ '^https://(clued|kooyumi)\.pixelgrav\.com(/|$)' and revoked_at is null) then
    raise exception 'whimwren_b8o_residue_left';
  end if;
end
$b8o$;
