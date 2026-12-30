-- Rollback for migration 20261231040000_whimwren_stored_names_v1.sql (names stored in rows, hashed into keys or written
-- into outside formats). Not a migration: it is kept outside supabase/migrations and is run by hand, as one
-- transaction, only if that migration has to be undone, and before any later migration changes the same functions.
--
-- What it does:
--   1. Executes every function definition the migration saved (whimwren_private.b8_fn14_backup_v1, kind stored_function).
--   2. Puts the old provider, domain, contract and MIME values back, on saved rows and on rows written since.
--   3. Drops the issuer conversion queue and its functions.
-- An issuer credential already converted to cv2 stays cv2: the restored resolvers accept both forms.
-- It refuses to run once a claim key exists, because a claim key made after the migration hashes the new names.
-- The backup rows are kept, so the migration can be applied again afterwards.
begin;
set local lock_timeout = '5s';
set local search_path = public, extensions;

do $rollback$
declare
  r record;
  n integer := 0;
begin
  if exists (select 1 from whimwren_private.integration_claims_v1)
     or exists (select 1 from whimwren_private.integrations_v1 where claim_key_sha256 is not null) then
    raise exception 'whimwren_stored_names_rollback_claim_key_exists';
  end if;
  for r in select row_key, old_value->>'definition' def
             from whimwren_private.b8_fn14_backup_v1 where kind = 'stored_function' order by row_key loop
    execute r.def;
    n := n + 1;
  end loop;
  if n <> 23 then
    raise exception 'whimwren_stored_names_rollback_backup: % saved function definitions (expected 23, kind stored_function)', n;
  end if;

  insert into whimwren_private.integration_providers_v1(provider, connection_dimension, connection_source, host_native, registry_version)
  select 'clued' || substr(provider, length('whimwren') + 1), connection_dimension, connection_source, host_native, registry_version
    from whimwren_private.integration_providers_v1 where provider in ('whimwren.oauth.v12', 'whimwren.binding.v1');
  insert into whimwren_private.integration_binding_domains_v1(domain, max_current_holders, registry_version)
  select 'clued.default.v1', max_current_holders, registry_version
    from whimwren_private.integration_binding_domains_v1 where domain = 'whimwren.default.v1';
  update whimwren_private.integrations_v1 set provider = 'clued' || substr(provider, length('whimwren') + 1)
    where provider in ('whimwren.oauth.v12', 'whimwren.binding.v1');
  update whimwren_private.integrations_v1 set active_binding_domain = 'clued.default.v1'
    where active_binding_domain = 'whimwren.default.v1';
  update whimwren_private.integration_connections_v1 set provider = 'clued' || substr(provider, length('whimwren') + 1)
    where provider in ('whimwren.oauth.v12', 'whimwren.binding.v1');
  delete from whimwren_private.integration_providers_v1 where provider in ('whimwren.oauth.v12', 'whimwren.binding.v1');
  delete from whimwren_private.integration_binding_domains_v1 where domain = 'whimwren.default.v1';

  alter table whimwren_private.integration_canonical_verifications_v1
    drop constraint integration_canonical_verifications_verification_contract_check;
  update whimwren_private.integration_canonical_verifications_v1 set verification_contract = 'clued.crv.v1';
  alter table whimwren_private.integration_canonical_verifications_v1
    add constraint integration_canonical_verifications_verification_contract_check check (verification_contract = 'clued.crv.v1');
  update public.whimwren_evidence set mime_type = 'application/vnd.clued.segment-input.v1+json'
    where mime_type = 'application/vnd.whimwren.segment-input.v1+json';

  drop table whimwren_private.issuer_credential_upgrades_v2;
  drop function whimwren_private.issuer_credential_upgrade_apply_v2();
  drop function whimwren_private.issuer_credential_upgrade_v2(uuid, bigint, text, text);
  raise notice 'whimwren_stored_names_rollback: % function definitions restored', n;
end
$rollback$;

commit;
