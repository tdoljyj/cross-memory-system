-- Whimwren Library folder names (Whimwren Task 4bea6f9b, Owner decision c0a763fc): the storage functions use the folder
-- names of the directory standard v0.8. The reserved guide folder is Start-Here (was 00_从这里开始) and a file written
-- outside every track is placed in Inbox (was 90_待归类).
--
-- Only four function bodies change. Registered roots, tracks and paths are data of one account; they are updated with the
-- Drive folders themselves, not here. History (jobs, committed mutations, receipts) is not touched.
--
-- Each body is patched only from the exact text production held on 2027-01-01 (md5 of prosrc), every anchor the stated
-- number of times, and the result must have the stated md5. A body that already has the result md5 is skipped, so the
-- file can run again. The old definitions are kept in whimwren_private.b8_storage_backup_v1 for the rollback file.
set local lock_timeout = '5s';
set local search_path = public, extensions;

create or replace function pg_temp.library_names_patch(sig text, from_md5 text, to_md5 text, edits text[]) returns void
language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure); cur text; i integer := 1;
  -- Under the old names (a test database before the rename expand) the production md5 cannot match; there only the
  -- exact anchor counts guard the edit.
  legacy boolean := to_regnamespace('whimwren' || '_private') is null;
begin
  select md5(prosrc) into cur from pg_proc where oid = sig::regprocedure;
  if not legacy and cur = to_md5 then return; end if;
  if legacy and position(edits[1] in body) = 0 and position(edits[2] in body) > 0 then return; end if;
  if not legacy and cur <> from_md5 then raise exception 'whimwren_library_names_body_changed: % %', sig, cur; end if;
  insert into whimwren_private.b8_storage_backup_v1(kind, row_key, old_value)
    values ('library_names_function', sig, to_jsonb(body)) on conflict do nothing;
  while i <= cardinality(edits) loop
    if (length(body) - length(replace(body, edits[i], ''))) <> length(edits[i]) * edits[i + 2]::integer then
      raise exception 'whimwren_library_names_anchor_mismatch: % / %', sig, edits[i];
    end if;
    body := replace(body, edits[i], edits[i + 1]);
    i := i + 3;
  end loop;
  execute body;
  select md5(prosrc) into cur from pg_proc where oid = sig::regprocedure;
  if not legacy and cur <> to_md5 then raise exception 'whimwren_library_names_result_mismatch: % %', sig, cur; end if;
  update whimwren_private.b8_storage_backup_v1 set new_value = to_jsonb(pg_get_functiondef(sig::regprocedure))
   where kind = 'library_names_function' and row_key = sig;
end $fn$;

select pg_temp.library_names_patch('whimwren_private.storage_directory_descriptor_v1(uuid,uuid)',
  'fe35d1826c786306c62aee10e9de6153', '0f273ed4d9ddb1ec117dfcab40cfc859', array['00_从这里开始', 'Start-Here', '1']);
select pg_temp.library_names_patch('whimwren_private.storage_onboard_tracks_valid_v1(jsonb)',
  'be31c5e8c9ab62b9822a9fc6a7310e57', 'dec8a38c0103036644f4057b9b51e651', array['00_从这里开始', 'Start-Here', '1']);
select pg_temp.library_names_patch('public.whimwren_storage_cloud_qualify_v1(uuid,jsonb)',
  '1e4f351db626eb03344fe00f64f66103', '3e4a30693915bb37c1f6d8c18d8c4d8e', array['00_从这里开始', 'Start-Here', '1']);
select pg_temp.library_names_patch('whimwren_private.storage_route_destination_v1(text,uuid,text)',
  '6856951c369381f95075281f6db6f7f0', '34f6fd35310fe201b9530b2c8a91be98',
  array['00_从这里开始', 'Start-Here', '1', '90_待归类', 'Inbox', '2']);

notify pgrst, 'reload schema';
