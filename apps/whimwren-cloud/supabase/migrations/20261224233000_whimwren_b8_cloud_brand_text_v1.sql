-- Whimwren rename B8, cloud brand text (task 489152fa). Draft.
--
-- One function body still wrote the old brand into the records a new self-service onboarding creates; this file says
-- Whimwren there (B8-T). No consent text is changed here (the disclosures the Owner confirms are in 20261224234000), and
-- no stored row is rewritten: Projects, Decisions and resource centers already created keep the names they were created
-- with, and an existing root folder is found by its root_folder_id, never by name. The default root folder name of a new
-- onboarding (Whimwren_资料中心) is set by the Worker (worker/storage-onboard-disclosure.ts), not here.
--
-- * storage_onboard_activate_v1: the Project a new self-service onboarding creates is named
--   "Whimwren 资料中心：<root>", its Decision is titled "使用 Google Drive「<root>」作为 Whimwren 资料根", and the
--   Decision's source_unavailable_reason names the Whimwren storage connection page. The Decision content (the
--   disclosure text the Owner confirmed, stored with its SHA-256 on the attempt) is unchanged.
-- (The integration revoke hint is not part of this change and is left as it is.)
--
-- Patched in place, as in 20261224230000: each function is changed only from the exact body the migration chain
-- (production on 2026-12-24 plus 20261224210000..20261224230000) holds (md5 of prosrc), every anchor must occur the stated number of
-- times, and the result must have the stated md5. A body that already has the result md5, or (changed again by a later
-- file) holds every replacement and no anchor, is skipped, so the file can run again.
set local lock_timeout = '5s';
set local search_path = public, extensions;

create or replace function pg_temp.b8t_patch(sig text, from_md5 text, to_md5 text, edits text[]) returns void
language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure); cur text; i integer := 1;
  -- Under the old names (a test database before the rename expand) every body prints clued_ identifiers, so the
  -- production md5 cannot match; there only the exact anchor counts guard the edit, as in 20261224230000.
  legacy boolean := to_regnamespace('whimwren' || '_private') is null;
begin
  select md5(prosrc) into cur from pg_proc where oid = sig::regprocedure;
  if not legacy and cur = to_md5 then return; end if;
  if legacy and position(edits[1] in body) = 0 and position(edits[2] in body) > 0 then return; end if;
  if not legacy and cur <> from_md5 then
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
  if not legacy and cur <> to_md5 then raise exception 'whimwren_b8t_result_mismatch: % %', sig, cur; end if;
end $fn$;

select pg_temp.b8t_patch($p$whimwren_private.storage_onboard_activate_v1(uuid,whimwren_private.storage_onboard_attempts_v1,whimwren_private.storage_oauth_apps_v1,jsonb)$p$,
  '447e2e4e86dd3d2de7d34c586cca2f28', '987cfa8f6810caa43595966cb019e017', array[
  $p$jsonb_build_object('name',left('Clued 资料中心：'||o.root_name,120),$p$,
  $p$jsonb_build_object('name',left('Whimwren 资料中心：'||o.root_name,120),$p$, '1',
  $p$'source_unavailable_reason','Native Owner confirmation on the Clued storage connection page.',$p$,
  $p$'source_unavailable_reason','Native Owner confirmation on the Whimwren storage connection page.',$p$, '1',
  $p$'」作为 Clued 资料根',200),$p$,
  $p$'」作为 Whimwren 资料根',200),$p$, '1']);

-- The body no longer names the old brand in these strings (comments may still mention history).
do $check$
begin
  if exists (select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'whimwren_private' and p.proname = 'storage_onboard_activate_v1'
        and (strpos(p.prosrc, 'Clued 资料') > 0 or strpos(p.prosrc, 'Clued storage connection page') > 0)) then
    raise exception 'whimwren_b8t_brand_text_left';
  end if;
end $check$;

notify pgrst, 'reload schema';
