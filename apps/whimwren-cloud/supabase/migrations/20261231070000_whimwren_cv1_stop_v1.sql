-- whimwren-release: breaking public.whimwren_issuer_present_v1 is dropped: only the previous Worker's scheduled step calls it, no request depends on it, and until the new Worker is out that step gets an error answer and only logs a warning
-- Whimwren rename, credential verifiers: stop accepting cv1.
--
-- A proof was hashed with the old name in it ('clued.credential-verifier.v1:', stored as cv1). Since 20261226015000 every
-- new credential is cv2 and a cv1 one becomes cv2 the first time its proof is presented; since 20261231040000 the same
-- holds for issuers. A row that is still cv1 now has therefore not been used since. After this file:
--
-- * credential_verifiers_v2 returns the cv2 form only, so a proof no longer matches a cv1 row. An internal proof of the
--   transaction still maps to the stored value it stands for, whatever its form, so that old rows can be revoked,
--   listed and cleaned up as before.
-- * credential_verifier_v1, both conversion queues with their functions, the calls that filled them and the exception
--   in the issuer history guard are gone, and so is public.whimwren_issuer_present_v1 (20261231050000, temporary).
-- * No row changes. Revoked, expired and never-used cv1 rows stay as history, and so do the checks that allow their form.
--
-- The file stops if an issuer that can still be used is cv1: its Worker would be locked out.
--
-- The old definitions are saved first in whimwren_private.b8_fn14_backup_v1 (kind cv1stop_function);
-- rollback/20261231070000_whimwren_cv1_stop_v1.rollback.sql puts them back.
--
-- A database without whimwren_private (the legacy-name replay before the rename expand) only loses the temporary function.
set local lock_timeout = '5s';
set local search_path = public, extensions;

drop function if exists public.whimwren_issuer_present_v1(text, text);

create or replace function pg_temp.cv1stop_patch(sig text, anchor text, replacement text) returns void
language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure);
begin
  if (length(body) - length(replace(body, anchor, ''))) <> length(anchor) then
    raise exception 'whimwren_cv1_stop_anchor_mismatch: % / %', sig, left(anchor, 80);
  end if;
  execute replace(body, anchor, replacement);
end $fn$;

do $do$
declare
  hits text;
begin
  if to_regnamespace('whim' || 'wren_private') is null then return; end if;

  select string_agg(c.issuer_id::text || ' generation ' || c.generation, ', ') into hits
    from whimwren_private.issuer_credentials_v1 c join whimwren_private.issuer_identities_v1 i on i.id = c.issuer_id
   where c.verifier like 'cv1:%' and c.state = 'active' and (c.valid_until is null or c.valid_until > clock_timestamp())
     and case i.kind
       when 'authorization' then exists (select 1 from whimwren_private.authorization_issuers_v12 a
                                          where a.token_hash = i.legacy_key and a.revoked_at is null)
       else exists (select 1 from whimwren_private.storage_oauth_apps_v1 s
                     where s.issuer_hash = i.legacy_key and s.revoked_at is null) end;
  if hits is not null then raise exception 'whimwren_cv1_stop_live_issuer: %', hits; end if;

  insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
  select 'cv1stop_function', p.oid::regprocedure::text, jsonb_build_object('definition', pg_get_functiondef(p.oid))
  from unnest(array[
    'whimwren_private.credential_verifier_v1(text)',
    'whimwren_private.credential_verifiers_v2(text)',
    'whimwren_private.credential_upgrade_apply_v2()',
    'whimwren_private.credential_upgrade_binding_v2(text)',
    'whimwren_private.issuer_credential_guard_v1()',
    'whimwren_private.issuer_credential_upgrade_apply_v2()',
    'whimwren_private.issuer_credential_upgrade_v2(uuid,bigint,text,text)',
    'whimwren_private.issuer_resolve_identity_v1(text,text)',
    'whimwren_private.issuer_resolve_identity_onboard_sweep_v1(text)',
    'whimwren_private.issuer_resolve_identity_policy_transition_v1(text,jsonb)',
    'whimwren_private.resolve_binding(text,text,text)',
    'whimwren_private.resolve_binding_action_v12(text,text,text,text)',
    'public.whimwren_resolve_binding(text,text)',
    'whimwren_private.integration_auth_binding_v1(text,uuid[],boolean)',
    'whimwren_private.storage_binding_v1(text,uuid,text)'
  ]) s(sig) join pg_catalog.pg_proc p on p.oid = s.sig::regprocedure
  on conflict do nothing;

  -- One form per proof.
  perform pg_temp.cv1stop_patch('whimwren_private.credential_verifiers_v2(text)',
    $p$    return array[whimwren_private.credential_verifier_v2(p_proof),
      'cv1:' || pg_catalog.encode(extensions.digest('clued.credential-verifier.v1:' || p_proof, 'sha256'), 'hex')];$p$,
    $p$    return array[whimwren_private.credential_verifier_v2(p_proof)];$p$);

  -- The central lookups no longer queue a conversion.
  perform pg_temp.cv1stop_patch(s.sig, $p$perform whimwren_private.credential_upgrade_binding_v2($p$ || s.arg || $p$);
  $p$, '')
    from (values
      ('whimwren_private.resolve_binding(text,text,text)', 'p_token_hash'),
      ('whimwren_private.resolve_binding_action_v12(text,text,text,text)', 'p_token_hash'),
      ('public.whimwren_resolve_binding(text,text)', 'p_token_hash'),
      ('whimwren_private.integration_auth_binding_v1(text,uuid[],boolean)', 'p_token_hash'),
      ('whimwren_private.storage_binding_v1(text,uuid,text)', 'p_hash')) s(sig, arg);
  perform pg_temp.cv1stop_patch(s.sig,
    $p$  perform whimwren_private.issuer_credential_upgrade_v2(c.issuer_id,c.generation,c.verifier,p_proof);
$p$, '')
    from unnest(array['whimwren_private.issuer_resolve_identity_v1(text,text)',
      'whimwren_private.issuer_resolve_identity_onboard_sweep_v1(text)',
      'whimwren_private.issuer_resolve_identity_policy_transition_v1(text,jsonb)']) s(sig);

  -- The issuer history is immutable again, without the exception for a conversion.
  perform pg_temp.cv1stop_patch('whimwren_private.issuer_credential_guard_v1()', $p$
  if tg_op='UPDATE' and old.state='active' and old.verifier ~ '^cv1:' and new.verifier ~ '^cv2:'
    and to_jsonb(new)-'verifier' = to_jsonb(old)-'verifier' then return new; end if;$p$, '');

  drop table whimwren_private.credential_upgrades_v2;
  drop table whimwren_private.issuer_credential_upgrades_v2;
  drop function whimwren_private.credential_upgrade_apply_v2();
  drop function whimwren_private.credential_upgrade_binding_v2(text);
  drop function whimwren_private.issuer_credential_upgrade_apply_v2();
  drop function whimwren_private.issuer_credential_upgrade_v2(uuid, bigint, text, text);
  drop function whimwren_private.credential_verifier_v1(text);
end $do$;

-- Guard: nothing computes the old form or calls what this file dropped.
do $do$
declare
  hits text;
begin
  if to_regnamespace('whim' || 'wren_private') is null then return; end if;
  select string_agg(p.oid::regprocedure::text, ', ') into hits
    from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
   where p.prokind in ('f', 'p') and n.nspname in ('public', 'whimwren_private')
     and p.prosrc ~ 'clued\.credential-verifier|credential_verifier_v1\(|credential_upgrade|whimwren_issuer_present_v1';
  if hits is not null then raise exception 'whimwren_cv1_stop_function_left: %', hits; end if;
end $do$;
