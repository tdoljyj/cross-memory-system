-- Whimwren rename B8, cloud consent text (task 489152fa). Draft.
--
-- The disclosures the Owner confirms said "Clued". This file says Whimwren in the ones the database renders, without
-- touching any consent already given.
--
-- How each disclosure is tied to consent (read from the code, 2026-12-24):
-- * Onboarding (storage-onboard-disclosure): the Worker renders the text, the database renders it again and refuses a
--   difference (storage_onboard_disclosure_changed), and the attempt stores the text with its SHA-256; the Decision
--   it creates holds that stored text. A text change therefore needs a new version: whimwren.storage-onboard-
--   disclosure/3 is the Whimwren wording. /2 keeps its exact text (storage_onboard_master_disclosure_v1 and
--   storage_master_disclosure_v1 are not changed), so an attempt begun with /2 by a Worker not yet redeployed still
--   verifies, and every stored /1 or /2 attempt keeps the text it was confirmed with. /3 behaves as /2 everywhere
--   (full scope profile, master switch initialised on activation).
-- * Master switch (storage-master-disclosure/1), background refresh on reconnect (storage-reconnect-refresh-
--   disclosure/1) and the other switches on the connection page: only the version id is sent, compared and stored
--   with the policy or read access; no text or hash of it is stored or compared, and no reader checks a stored id
--   against the current one. Their ids are kept, so every active policy and read access stays as it is. The one
--   place the database writes such text is the Decision a fresh reconnect creates; it now renders the Whimwren
--   wording (storage_master_disclosure_v2 and the refresh sentence), matching what the page shows.
--
-- Patched in place, as in 20261224230000: from the exact chain body (md5 of prosrc), each anchor occurring the stated
-- number of times, to the stated md5; a body already at the result md5, or (changed again by a later file) holding
-- every replacement and no anchor, is skipped, so the file can run again. The
-- CHECK constraint is swapped only from its exact definition and is skipped once it lists /3.
set local lock_timeout = '5s';
set local search_path = public, extensions;

-- 1. The Whimwren wording, next to the unchanged /2 renderers.
CREATE OR REPLACE FUNCTION whimwren_private.storage_master_disclosure_v2(p_root text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select '开启总开关后，你授权的 Agent 可以在「'||p_root||'」内查看文件名和目录、读取文件内容、按内容搜索、新建文件与目录、上传支持的文件，并纳管你自己拥有的已有文件和文件夹。纳管后可以改名、移动、覆盖文本内容、移入回收站和恢复，也可以移动整个文件夹。已有对象仍须先纳管，每次操作仍须通过目录和任务检查，并留下回执。'||E'\n'||
    '读取到的内容会发送给该 Agent 所用的模型服务，已经返回的内容无法收回。覆盖前的内容按原规则保留为 Drive 版本；回收站不立即永久删除，但 Google 会在 30 天后自动永久删除。批量回收站确认和每小时额度继续生效。'||E'\n'||
    'Google 授权页会请求“查看、修改、创建和删除你 Google 云端硬盘中的所有文件”。Whimwren 服务端将操作限制在这个目录内；Google 授权本身覆盖整个云端硬盘。只有 Google 实际授予所需范围、全部权限生效后，总开关才显示全开。'||E'\n'||
    '关闭总开关会停止此连接的全部 Agent 文件操作，不删除文件，也不撤回 Google 授权。已经完成的读取和改动无法收回；尚未结束的文件任务需先核对结束。调整细项后，总开关会按实际权限显示部分开启。'
$function$;
CREATE OR REPLACE FUNCTION whimwren_private.storage_onboard_master_disclosure_v2(p_input jsonb)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select '点击“确认并连接 Google Drive”即表示你确认：Whimwren 使用你 Google 云端硬盘中的「'||(p_input->'root'->>'name')||'」作为资料根目录'||
    case when p_input->'root'->>'mode'='new' then '，在“我的云端硬盘”下新建该目录及子目录' else '，并在该目录下新建子目录' end||
    (select string_agg('「'||x||'」','' order by n) from jsonb_array_elements_text(p_input->'tracks') with ordinality t(x,n))||
    '，并以你的名义记录这一决定。'||
    case when p_input->'normal_use_requested'='true'::jsonb then E'\n'||whimwren_private.storage_master_disclosure_v2(p_input->'root'->>'name')||E'\n连接完成并取得完整授权后，总开关默认全开。\n'
      else E'\n连接完成后，总开关关闭，全部 Agent 文件操作停止。\n' end||
    case when p_input->'default_refresh_requested'='true'::jsonb then 'Whimwren 会在后台自动续期 Google 授权，直到你关闭或断开连接。' else '' end||
    '你可以随时在连接页关闭总开关或断开连接。'
$function$;
revoke all on function whimwren_private.storage_master_disclosure_v2(text) from public, anon, authenticated, service_role;
revoke all on function whimwren_private.storage_onboard_master_disclosure_v2(jsonb) from public, anon, authenticated, service_role;

-- 2. Onboarding attempts may carry /3.
do $chk$
declare cur text;
begin
  select pg_get_constraintdef(k.oid) into cur from pg_constraint k
    where k.conrelid = 'whimwren_private.storage_onboard_attempts_v1'::regclass and k.conname = 'storage_onboard_attempts_v1_disclosure_version_check';
  if cur is null then raise exception 'whimwren_b8u_constraint_missing'; end if;
  if position('storage-onboard-disclosure/3' in cur) > 0 then return; end if;
  -- A test database built under the old names prints clued_private where production prints whimwren_private; the
  -- pinned md5 is of the production text (spelled in two parts so the tests' name translation leaves it alone).
  if md5(replace(cur, 'clued' || '_private.', 'whimwren' || '_private.')) <> 'a91cdfa04c3038fe76217f66ed5e867a' then
    raise exception 'whimwren_b8u_constraint_changed'; end if;
  alter table whimwren_private.storage_onboard_attempts_v1 drop constraint storage_onboard_attempts_v1_disclosure_version_check,
    add constraint storage_onboard_attempts_v1_disclosure_version_check check (whimwren_private.storage_contract_id_v1(disclosure_version) in
      ('whimwren.storage-onboard-disclosure/1', 'whimwren.storage-onboard-disclosure/2', 'whimwren.storage-onboard-disclosure/3')) not valid;
  alter table whimwren_private.storage_onboard_attempts_v1 validate constraint storage_onboard_attempts_v1_disclosure_version_check;
end $chk$;

-- 3. Function bodies.
create or replace function pg_temp.b8u_patch(sig text, from_md5 text, to_md5 text, edits text[]) returns void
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
        raise exception 'whimwren_b8u_body_changed: %', sig;
      end if;
      i := i + 3;
    end loop;
    return;
  end if;
  while i <= cardinality(edits) loop
    if (length(body) - length(replace(body, edits[i], ''))) <> length(edits[i]) * edits[i + 2]::integer then
      raise exception 'whimwren_b8u_anchor_mismatch: % / %', sig, left(edits[i], 80);
    end if;
    body := replace(body, edits[i], edits[i + 1]);
    i := i + 3;
  end loop;
  execute body;
  select md5(prosrc) into cur from pg_proc where oid = sig::regprocedure;
  if not legacy and cur <> to_md5 then raise exception 'whimwren_b8u_result_mismatch: % %', sig, cur; end if;
end $fn$;

-- whimwren_storage_onboard_v1: accept /3 and verify it against the Whimwren renderer; /2 still against its own.
select pg_temp.b8u_patch($p$public.whimwren_storage_onboard_v1(text,jsonb)$p$,
  'fa8a4743dc931c6a2eaabb5bcc667e89', '00cfcf344bff1dbe927507b3c14d0459', array[
  $p$not in ('whimwren.storage-onboard-disclosure/1','whimwren.storage-onboard-disclosure/2') then$p$,
  $p$not in ('whimwren.storage-onboard-disclosure/1','whimwren.storage-onboard-disclosure/2','whimwren.storage-onboard-disclosure/3') then$p$, '1',
  $p$      whimwren_private.storage_onboard_master_disclosure_v1(p_input) then
      raise exception 'storage_onboard_disclosure_changed' using errcode='40001'; end if;$p$,
  $p$      whimwren_private.storage_onboard_master_disclosure_v1(p_input) then
      raise exception 'storage_onboard_disclosure_changed' using errcode='40001'; end if;
    if whimwren_private.storage_contract_id_v1(p_input->>'disclosure_version')='whimwren.storage-onboard-disclosure/3' and p_input->>'disclosure_text' is distinct from
      whimwren_private.storage_onboard_master_disclosure_v2(p_input) then
      raise exception 'storage_onboard_disclosure_changed' using errcode='40001'; end if;$p$, '1']);

-- The three places that read /2 as "full scope with the master switch" read /3 the same way.
select pg_temp.b8u_patch($p$whimwren_private.ii_priv_storage_onboard_oauth_v1(text,jsonb)$p$,
  '84741197adb7ad956f1d717689302bca', '5d082b50beba3dab3364cbbfd6467218', array[
  $p$whimwren_private.storage_contract_id_v1(o.disclosure_version)='whimwren.storage-onboard-disclosure/2'$p$,
  $p$whimwren_private.storage_contract_id_v1(o.disclosure_version) in ('whimwren.storage-onboard-disclosure/2','whimwren.storage-onboard-disclosure/3')$p$, '1']);
select pg_temp.b8u_patch($p$whimwren_private.storage_onboard_view_v1(whimwren_private.storage_onboard_attempts_v1)$p$,
  '862cb99277b11060df281cea26542a25', '33e0ecc841e36218e02743e706e61037', array[
  $p$whimwren_private.storage_contract_id_v1(o.disclosure_version)='whimwren.storage-onboard-disclosure/2'$p$,
  $p$whimwren_private.storage_contract_id_v1(o.disclosure_version) in ('whimwren.storage-onboard-disclosure/2','whimwren.storage-onboard-disclosure/3')$p$, '1']);
-- (from the body 20261224231000 leaves)
select pg_temp.b8u_patch($p$whimwren_private.storage_onboard_activate_v1(uuid,whimwren_private.storage_onboard_attempts_v1,whimwren_private.storage_oauth_apps_v1,jsonb)$p$,
  '987cfa8f6810caa43595966cb019e017', 'f82b8b306adedfd23cd56e12ae32ce7a', array[
  $p$whimwren_private.storage_contract_id_v1(o.disclosure_version)='whimwren.storage-onboard-disclosure/2'$p$,
  $p$whimwren_private.storage_contract_id_v1(o.disclosure_version) in ('whimwren.storage-onboard-disclosure/2','whimwren.storage-onboard-disclosure/3')$p$, '3']);

-- whimwren_storage_owner_lifecycle_v1: the fresh-reconnect Decision records the Whimwren wording the page shows.
select pg_temp.b8u_patch($p$public.whimwren_storage_owner_lifecycle_v1(text,jsonb)$p$,
  '7cd17cfa7ec026cf3747d1cc5c16ad93', '4bc7293b9ec997b716b065ec8193e296', array[
  $p$          whimwren_private.storage_master_disclosure_v1(coalesce(p.display_name,p.managed_root))||$p$,
  $p$          whimwren_private.storage_master_disclosure_v2(coalesce(p.display_name,p.managed_root))||$p$, '1',
  $p$E'\n授权成功后，允许 Clued 在后台自动续签此连接，$p$,
  $p$E'\n授权成功后，允许 Whimwren 在后台自动续签此连接，$p$, '1']);

-- 4. Only the /2 renderers (kept for the consents given under them) still hold the old consent wording.
do $check$
declare names text;
begin
  select string_agg(n.nspname || '.' || p.proname, ', ' order by p.proname) into names
  from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  where n.nspname in ('public', 'whimwren_private')
    and p.proname in ('whimwren_storage_onboard_v1', 'whimwren_storage_owner_lifecycle_v1', 'storage_master_disclosure_v2',
      'storage_onboard_master_disclosure_v2', 'storage_onboard_activate_v1')
    and (strpos(p.prosrc, 'Clued 服务端') > 0 or strpos(p.prosrc, 'Clued 使用你') > 0 or strpos(p.prosrc, 'Clued 会在后台') > 0
      or strpos(p.prosrc, '允许 Clued') > 0);
  if names is not null then raise exception 'whimwren_b8u_brand_text_left: %', names; end if;
end $check$;

notify pgrst, 'reload schema';
