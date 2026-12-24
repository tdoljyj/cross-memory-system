-- Whimwren rename B8, cloud brand text (task 489152fa). Draft.
--
-- Two function bodies still wrote the old brand into text an Owner or Agent reads; this file says Whimwren there. No
-- consent text is changed here (the disclosures the Owner confirms are in 20261224232000), and no stored row is
-- rewritten: records already created keep the names they were created with.
--
-- * storage_onboard_activate_v1: the Project a new self-service onboarding creates is named
--   "Whimwren 资料中心：<root>", its Decision is titled "使用 Google Drive「<root>」作为 Whimwren 资料根", and the
--   Decision's source_unavailable_reason names the Whimwren storage connection page. The Decision content (the
--   disclosure text the Owner confirmed, stored with its SHA-256 on the attempt) is unchanged.
-- * integration_revoke_core_v1: the hint returned when other connections of an Integration remain.
--
-- Patched in place, as in 20261224230000: each function is changed only from the exact body the migration chain
-- (production on 2026-12-24 plus 20261224230000) holds (md5 of prosrc), every anchor must occur the stated number of
-- times, and the result must have the stated md5. A body that already has the result md5, or (changed again by a later
-- file) holds every replacement and no anchor, is skipped, so the file can run again.
set local lock_timeout = '5s';
set local search_path = public, extensions;

create or replace function pg_temp.b8t_patch(sig text, from_md5 text, to_md5 text, edits text[]) returns void
language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure); cur text; i integer := 1;
begin
  select md5(prosrc) into cur from pg_proc where oid = sig::regprocedure;
  if cur = to_md5 then return; end if;
  if cur <> from_md5 then
    -- Applied already and changed again by a later file (a rerun of the chain): no anchor left, every replacement there.
    while i <= cardinality(edits) loop
      if position(edits[i] in body) > 0 or position(edits[i + 1] in body) = 0 then
        raise exception 'whimwren_b8t_body_changed: %', sig;
      end if;
      i := i + 3;
    end loop;
    return;
  end if;
  while i <= cardinality(edits) loop
    if (length(body) - length(replace(body, edits[i], ''))) <> length(edits[i]) * edits[i + 2]::integer then
      raise exception 'whimwren_b8t_anchor_mismatch: % / %', sig, left(edits[i], 80);
    end if;
    body := replace(body, edits[i], edits[i + 1]);
    i := i + 3;
  end loop;
  execute body;
  select md5(prosrc) into cur from pg_proc where oid = sig::regprocedure;
  if cur <> to_md5 then raise exception 'whimwren_b8t_result_mismatch: % %', sig, cur; end if;
end $fn$;

select pg_temp.b8t_patch($p$whimwren_private.storage_onboard_activate_v1(uuid,whimwren_private.storage_onboard_attempts_v1,whimwren_private.storage_oauth_apps_v1,jsonb)$p$,
  '447e2e4e86dd3d2de7d34c586cca2f28', '987cfa8f6810caa43595966cb019e017', array[
  $p$jsonb_build_object('name',left('Clued 资料中心：'||o.root_name,120),$p$,
  $p$jsonb_build_object('name',left('Whimwren 资料中心：'||o.root_name,120),$p$, '1',
  $p$'source_unavailable_reason','Native Owner confirmation on the Clued storage connection page.',$p$,
  $p$'source_unavailable_reason','Native Owner confirmation on the Whimwren storage connection page.',$p$, '1',
  $p$'」作为 Clued 资料根',200),$p$,
  $p$'」作为 Whimwren 资料根',200),$p$, '1']);

select pg_temp.b8t_patch($p$whimwren_private.integration_revoke_core_v1(jsonb,uuid,jsonb,text,text,uuid[],timestamp with time zone,timestamp with time zone)$p$,
  '1bc9dfb92567869d9b983bc305932279', '7d25bb7f669558fa7d3947a8955f30e7', array[
  $p$revoke the whole Integration in Clued to revoke them.$p$,
  $p$revoke the whole Integration in Whimwren to revoke them.$p$, '1']);

-- Neither body names the old brand in a string any more (comments may still mention history).
do $check$
begin
  if exists (select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'whimwren_private' and p.proname in ('storage_onboard_activate_v1', 'integration_revoke_core_v1')
        and (strpos(p.prosrc, 'Clued 资料') > 0 or strpos(p.prosrc, 'Clued storage connection page') > 0
          or strpos(p.prosrc, 'Integration in Clued') > 0)) then
    raise exception 'whimwren_b8t_brand_text_left';
  end if;
end $check$;

notify pgrst, 'reload schema';
