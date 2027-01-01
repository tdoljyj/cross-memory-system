-- Text upload (Whimwren Task 1495633e): the binary channel also takes md, txt, csv and json, so a large text file can
-- be PUT from disk instead of being written out in a tool call. Size limits, levels and the gate are unchanged.
-- Only the extension <-> MIME table changes; it mirrors kernel/host/resource-center-storage-binary.mjs, which also
-- requires these four types to be UTF-8 without NUL. Macro-enabled, executable, script, HTML/XHTML/SVG and
-- Google-native types stay absent.
set local lock_timeout = '5s';

create or replace function whimwren_private.storage_binary_mime_v1(p_path text,p_mime text)
returns boolean language plpgsql immutable set search_path='' as $$
declare name text; ext text; bad constant text:='(\\|//|/\./|/\.\./|/\.$|/\.\.$|/$)';
begin
  if p_path is null or p_mime is null or length(p_path) not between 1 and 1000 or p_path ~ bad or strpos(p_path,'/')=0 then return false; end if;
  name:=regexp_replace(p_path,'^.*/','');
  if strpos(name,'.')<=1 or right(name,1)='.' then return false; end if;
  ext:=lower(regexp_replace(name,'^.*\.',''));
  -- An unlisted extension yields NULL, which must refuse (never pass through as unknown).
  return coalesce(p_mime = case ext
    when 'png' then 'image/png' when 'jpg' then 'image/jpeg' when 'jpeg' then 'image/jpeg'
    when 'gif' then 'image/gif' when 'webp' then 'image/webp' when 'pdf' then 'application/pdf'
    when 'zip' then 'application/zip'
    when 'docx' then 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    when 'xlsx' then 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    when 'pptx' then 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    when 'odt' then 'application/vnd.oasis.opendocument.text'
    when 'ods' then 'application/vnd.oasis.opendocument.spreadsheet'
    when 'odp' then 'application/vnd.oasis.opendocument.presentation'
    when 'md' then 'text/markdown' when 'txt' then 'text/plain'
    when 'csv' then 'text/csv' when 'json' then 'application/json' end,false);
end $$;
