-- Whimwren rename B8, cloud storage step 3b ("purge the old-name ciphertext"), task 489152fa. Draft.
--
-- 20261223180000 left two kinds of ciphertext under the clued.storage-credential/1 contract id, because the id is
-- AES-GCM authenticated data and the key lives only in the Worker, so the database cannot re-encrypt them. On rows
-- that can never be used again the Owner decided to clear that ciphertext for good, so no clued id remains there:
--
-- * storage_connections_v1.credential_envelope of every revoked connection. The column is nullable and the table's
--   own check only demands an envelope on an active connection, so it is set to null, the same state as a connection
--   revoked before it ever held a credential. Nothing else on the row changes (version, credential_version,
--   receipt_id and the auth fields stay as they are, so the mode guard and the policy consistency trigger see no
--   change). Every reader of the envelope refuses a revoked connection before it reads it
--   (storage_connection_current_v1 / storage_connection_recovery_v1 / storage_binding_v1, or an explicit state and
--   revoked_at fence); the one that does not, storage_demand_prepare_v1 for an owner demand, refuses a null envelope,
--   which is what it already does for a revoked connection that never held one.
-- * storage_oauth_attempts_v1.verifier_envelope of every attempt that has expired or completed. The column is
--   NOT NULL, so it is set to the fixed marker {"purged":true} rather than dropping the constraint; the marker names
--   no contract and storage_envelope_valid_v1 rejects it. Rows are not deleted: storage_refresh_token_issuance_v1
--   references them and counts Google refresh tokens by them. Every reader of the verifier (claim in the connection,
--   recovery and onboard flows) refuses an attempt that is expired or not 'prepared' before it reads it; the status
--   trigger fires only on a status change, and this file changes no status.
--
-- Rows are chosen by state and by the clued contract id, never by id, so a rerun finds nothing left to do. A
-- connection that is not revoked keeps its envelope (it is re-encrypted under whimwren when the Owner reconnects),
-- and an attempt that is still open is left alone, so a sign-in under way at deploy time still finishes; it is
-- reported with a notice, and the step that drops the old names clears whatever is left once it has expired.
--
-- * disclosure_version (a plain consent id) of every finished OAuth and onboard attempt is respelled to whimwren.*.
-- Not touched: the audit and history logs, by the Owner's earlier decision.
set local lock_timeout = '5s';
set local search_path = public, extensions;

do $guard$
begin
  -- The writers must already seal under whimwren ids (20261223170000), and the envelope check must take them
  -- (20261223150000), or clearing an old envelope could leave the next one unwritable.
  if not exists (select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = 'whimwren_resource_center_mutation_journal_v1'
        and p.prosrc like '%regexp_replace(v_exact_binding->>''policy_version''%') then
    raise exception 'whimwren_b8p_requires_20261223170000: mutation journal';
  end if;
  if not exists (select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'whimwren_private' and p.proname = 'storage_policy_scope_digest_v3'
        and p.prosrc like '%whimwren.storage-account-scope/3%') then
    raise exception 'whimwren_b8p_requires_20261223170000: scope digest';
  end if;
  if not whimwren_private.storage_envelope_valid_v1(jsonb_build_object('contract', 'whimwren.storage-credential/1',
      'key_id', 'k', 'nonce', 'AAAAAAAAAAAAAAAA', 'ciphertext', repeat('A', 23))) then
    raise exception 'whimwren_b8p_requires_20261223150000: envelope check';
  end if;
end $guard$;

do $live$
declare n integer;
begin
  -- A revoked connection must not still carry live authority.
  select count(*) into n
  from whimwren_private.storage_connections_v1 c
  where c.state = 'revoked' and c.credential_envelope->>'contract' ~ '^clued\.'
    and (c.revoked_at is null
      or exists (select 1 from whimwren_private.storage_account_policies_v2 p where p.connection_id = c.id and p.state = 'active'));
  if n > 0 then
    raise exception 'whimwren_b8p_live_connection: % revoked connections still look live', n;
  end if;
  -- An open attempt (prepared or claimed, not yet expired) may still be claimed or completed with its verifier,
  -- so it is skipped, not refused.
  select count(*) into n
  from whimwren_private.storage_oauth_attempts_v1 x
  where x.verifier_envelope->>'contract' ~ '^clued\.'
    and x.status <> 'completed' and x.expires_at > clock_timestamp();
  if n > 0 then
    raise notice 'whimwren_b8p_open_attempt: % open OAuth attempts with a clued verifier are left until they end', n;
  end if;
  select count(*) into n
  from whimwren_private.storage_onboard_attempts_v1 o
  where o.disclosure_version ~ '^clued\.' and o.state in ('begun', 'credential_staged') and o.expires_at > clock_timestamp();
  if n > 0 then
    raise notice 'whimwren_b8p_open_onboard: % open onboard attempts with a clued consent version are left until they end', n;
  end if;
end $live$;

update whimwren_private.storage_connections_v1 c
  set credential_envelope = null
  where c.state = 'revoked' and c.revoked_at is not null
    and c.credential_envelope->>'contract' ~ '^clued\.';

-- One update for both columns: the consent version an attempt recorded is a plain id (not ciphertext). On a finished
-- attempt nothing reads it (completion copied it into the consent and receipt rows, which keep their own copy), so
-- it is respelled to the whimwren form in the same update. Both forms pass every CHECK (20261223150000).
update whimwren_private.storage_oauth_attempts_v1 x
  set verifier_envelope = case when x.verifier_envelope->>'contract' ~ '^clued\.'
        then '{"purged":true}'::jsonb else x.verifier_envelope end,
      disclosure_version = case when x.disclosure_version ~ '^clued\.storage-[a-z0-9.-]+/[0-9]+$'
        then 'whimwren.' || substr(x.disclosure_version, 7) else x.disclosure_version end
  where (x.verifier_envelope->>'contract' ~ '^clued\.' or x.disclosure_version ~ '^clued\.storage-[a-z0-9.-]+/[0-9]+$')
    and (x.status = 'completed' or x.expires_at <= clock_timestamp());

-- The same respelling for finished onboard attempts. Open ones are left, as above.

update whimwren_private.storage_onboard_attempts_v1 o
  set disclosure_version = 'whimwren.' || substr(o.disclosure_version, 7)
  where o.disclosure_version ~ '^clued\.storage-[a-z0-9.-]+/[0-9]+$'
    and (o.state in ('completed', 'failed', 'expired') or o.expires_at <= clock_timestamp());

do $check$
declare n integer;
begin
  select count(*) into n from whimwren_private.storage_connections_v1 c
  where c.state = 'revoked' and c.credential_envelope->>'contract' ~ '^clued\.';
  if n > 0 then raise exception 'whimwren_b8p_left: % revoked connections', n; end if;
  select count(*) into n from whimwren_private.storage_oauth_attempts_v1 x
  where x.verifier_envelope->>'contract' ~ '^clued\.' and (x.status = 'completed' or x.expires_at <= clock_timestamp());
  if n > 0 then raise exception 'whimwren_b8p_left: % finished OAuth attempts', n; end if;
  select count(*) into n from whimwren_private.storage_oauth_attempts_v1 x
  where x.disclosure_version ~ '^clued\.' and (x.status = 'completed' or x.expires_at <= clock_timestamp());
  if n > 0 then raise exception 'whimwren_b8p_left: % finished OAuth attempts with a clued consent version', n; end if;
end $check$;
