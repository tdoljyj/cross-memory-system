-- Whimwren rename B8, revoke hint text (task 489152fa). Draft.
--
-- integration_revoke_core_v1 still named the old brand in the hint it returns when other connections of an
-- Integration remain; this file says Whimwren there. Nothing else changes: no other function, no consent text and no
-- stored row. (The PDF extractor check text in the same change lives in the Worker, not here.)
--
-- Patched in place, as in 20261224230000: the function is changed only from the exact body the migration chain
-- (production on 2026-12-24 plus 20261224230000) holds (md5 of prosrc), the anchor must occur exactly once, and the
-- result must have the stated md5. A body that already has the result md5, or (changed again by a later file) holds
-- the replacement and no anchor, is skipped, so the file can run again.
set local lock_timeout = '5s';
set local search_path = public, extensions;

create or replace function pg_temp.b8r_patch(sig text, from_md5 text, to_md5 text, edits text[]) returns void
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
        raise exception 'whimwren_b8r_body_changed: %', sig;
      end if;
      i := i + 3;
    end loop;
    return;
  end if;
  while i <= cardinality(edits) loop
    if (length(body) - length(replace(body, edits[i], ''))) <> length(edits[i]) * edits[i + 2]::integer then
      raise exception 'whimwren_b8r_anchor_mismatch: % / %', sig, left(edits[i], 80);
    end if;
    body := replace(body, edits[i], edits[i + 1]);
    i := i + 3;
  end loop;
  execute body;
  select md5(prosrc) into cur from pg_proc where oid = sig::regprocedure;
  if not legacy and cur <> to_md5 then raise exception 'whimwren_b8r_result_mismatch: % %', sig, cur; end if;
end $fn$;

select pg_temp.b8r_patch($p$whimwren_private.integration_revoke_core_v1(jsonb,uuid,jsonb,text,text,uuid[],timestamp with time zone,timestamp with time zone)$p$,
  '1bc9dfb92567869d9b983bc305932279', '7d25bb7f669558fa7d3947a8955f30e7', array[
  $p$revoke the whole Integration in Clued to revoke them.$p$,
  $p$revoke the whole Integration in Whimwren to revoke them.$p$, '1']);

-- The body no longer names the old brand in the hint (comments may still mention history).
do $check$
begin
  if exists (select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'whimwren_private' and p.proname = 'integration_revoke_core_v1'
        and strpos(p.prosrc, 'Integration in Clued') > 0) then
    raise exception 'whimwren_b8r_brand_text_left';
  end if;
end $check$;

notify pgrst, 'reload schema';
