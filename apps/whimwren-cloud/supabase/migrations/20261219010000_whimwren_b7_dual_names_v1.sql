-- B7-2 (task 489152fa, PLAN-489152fa-B7-20261218 §2): 改名窗口的 DB expand 迁移。
--
-- 窗口内新旧名字都认（expand），不在这一份里删旧名（收缩归 B8）。已应用迁移字节不动，全部在现有函数体/约束上原地扩。
--
-- 一、暂存引用（stagingRef）：20261205100000 的白名单是两条旧名，这里加认两条新名
--     refs/heads/whimwren-train/staging、refs/heads/whimwren-train/staging-hosted；缺省仍落旧名；.tmp 不被接受。
--     实现上不去改 20261205100000 的替换文本：那份迁移自己的重入检查（"替换文本恰出现 times 次即跳过"）要求它的
--     替换文本在函数体里逐字还在（train-parallel-bisect-db.test.mjs 的 B⑥′ 会把它再执行一次）。所以改成在它那条
--     `if ... then raise CI_COMMAND_INVALID` 之前把新名暂存到 payload 的临时键、把 payload->>'stagingRef' 换成旧名让
--     原校验通过，紧跟 `end if;` 之后（其替换文本之外）再还原，20261205100000 第 1c 步照原样把新名记进暂存意图。
--     ci_train_required_run_command_v2 的守卫本来就是 coalesce(staging_intent->>'stagingRef','refs/heads/whimwren-train/staging')
--     （20261205100000:46-47），新名按意图走，不用改。
-- 二、检查名：CHECK 约束（20261106150000:78-80）扩成新旧共 9 名，新名按 config/whimwren-rename-map.json b4-check-names
--     与 scripts/ci/merge-admission-policy.mjs:407-409 的映射：
--       kooyumi-work-admission → whimwren-work-admission
--       kooyumi-admission-verified → whimwren-admission-verified
--       kooyumi-merge-slot → whimwren-merge-slot
--     （gitleaks / trivy / contract-placement 不是 kooyumi 名，不改）。
--     名单校验：20261023092957:942（ci_publish_prepare_v1 入参白名单）、:1030（phase>=4 列车租约守卫）、
--     :1035（CI_OTHER_GREEN_EXISTS 守卫）、:1047（绿账行记账）；20261106150000:373-377（同一函数的白名单与 phase>=4 守卫，
--     它是前者之后的替换）；20261106090000:468,471（同一处的 publication_pending 记账分支）→ 都新旧双认。
--     角色→名推导 20261029050000:45-48（work_claim_independent_identity_valid_v1）：角色推导出名仍是旧名，
--     收到的 check_name ∈ {旧名, 对应新名} 都收，且 effect_text 用收到的名字算（与新名调用方自己算的哈希一致；
--     旧名调用方哈希不变）。
--     服务端下发名 20261126174100:1632（ci_train_command_v2 publication_begin_independent 的 checkName）、
--     :1894（ci_train_wire_v2 publication_finish/revoke_check/reconcile 的 checkName）：收到的 new/old 两个名字都认，
--     别的值照旧落旧名。
--
-- 可重入：pg_temp 锚点替换器（沿用 20261205100000:12-22 的写法）已替换过即跳过，锚点次数不符即抛；
-- CHECK 约束已含新名即跳过。B5b 的 expand 改名（20261217000000）把 clued_private 换成 whimwren_private 并把函数名/表名
-- 留在原处（只有 clued_ 前缀的对象改名），所以这里按“新 schema 存在就用新 schema，否则用旧 schema”解析签名；
-- 锚点里全不带 schema 限定，改名前后同一段文本。

create function pg_temp.whimwren_b7_pick(new_sig text, old_sig text) returns text
language plpgsql as $$
begin
  if to_regprocedure(new_sig) is not null then return new_sig; end if;
  if to_regprocedure(old_sig) is not null then return old_sig; end if;
  raise exception 'whimwren_b7_function_missing: % / %', new_sig, old_sig;
end $$;

-- 本迁移自己用的锚点替换器（沿用 20261205100000:12-22，pg_temp 随会话走）。
create function pg_temp.whimwren_b7_patch(sig text, anchor text, replacement text, times integer default 1) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  -- 已替换过（替换后的文本恰有 times 处）：重入时什么都不做。只看替换文本。
  if (length(body)-length(replace(body,replacement,'')))=length(replacement)*times then return; end if;
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times then
    raise exception 'whimwren_b7_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  body:=replace(body,anchor,replacement);
  execute body;
end $$;

-- 1. 检查名 CHECK 约束：6 名 → 9 名（旧 6 + 新 3）。
do $b7check$
declare
  tbl text:=coalesce(to_regclass('whimwren_private.ci_publish_keys_v1'),to_regclass('clued_private.ci_publish_keys_v1'))::text;
  def text;
begin
  if tbl is null then raise exception 'whimwren_b7_check_table_missing'; end if;
  select pg_get_constraintdef(k.oid) into def from pg_constraint k
    where k.conrelid=tbl::regclass and k.conname='ci_publish_keys_v1_check_name_check';
  if def is null then raise exception 'whimwren_b7_check_constraint_missing: %',tbl; end if;
  if position('whimwren-work-admission' in def)>0 then return; end if;  -- 已扩过（重入）
  execute format('alter table %s drop constraint ci_publish_keys_v1_check_name_check',tbl);
  execute format('alter table %s add constraint ci_publish_keys_v1_check_name_check check(check_name in '
    || '(''gitleaks'',''trivy'',''contract-placement'',''kooyumi-admission-verified'',''kooyumi-merge-slot'',''kooyumi-work-admission'','
    || '''whimwren-admission-verified'',''whimwren-merge-slot'',''whimwren-work-admission''))',tbl);
end $b7check$;

do $b7$
declare
  v_batch text:=pg_temp.whimwren_b7_pick(
    'whimwren_private.ci_train_batch_command_v2(whimwren_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)',
    'clued_private.ci_train_batch_command_v2(clued_private.ci_nodes_v1,text,bigint,text,jsonb,jsonb)');
  v_publish text:=pg_temp.whimwren_b7_pick(
    'whimwren_private.ci_publish_prepare_v1(uuid,uuid,uuid,uuid,bigint,jsonb)',
    'clued_private.ci_publish_prepare_v1(uuid,uuid,uuid,uuid,bigint,jsonb)');
  v_identity text:=pg_temp.whimwren_b7_pick(
    'whimwren_private.work_claim_independent_identity_valid_v1(jsonb)',
    'clued_private.work_claim_independent_identity_valid_v1(jsonb)');
  v_command text:=pg_temp.whimwren_b7_pick(
    'whimwren_private.ci_train_command_v2(whimwren_private.ci_nodes_v1,text,jsonb)',
    'clued_private.ci_train_command_v2(clued_private.ci_nodes_v1,text,jsonb)');
  v_wire text:=pg_temp.whimwren_b7_pick(
    'whimwren_private.ci_train_wire_v2(whimwren_private.ci_nodes_v1,text,jsonb)',
    'clued_private.ci_train_wire_v2(clued_private.ci_nodes_v1,text,jsonb)');
begin
  -- 2a. 暂存引用：staging_prepare 入参校验之前，新暂存引用暂存到 payload 临时键、stagingRef 先换成旧名。
  --     锚点是 20261205100000 第 1b 步替换文本之前的原文（20261126174100:816-817）。
  perform pg_temp.whimwren_b7_patch(v_batch,
    $a$      if coalesce(payload->>'generationRefOid','') !~ '^[0-9a-f]{40}$'
        or payload ? 'successorRefOid' and coalesce(payload->>'successorRefOid','') !~ '^[0-9a-f]{40}$'$a$,
    $r$      if payload ? 'stagingRef' and payload->>'stagingRef' in ('refs/heads/whimwren-train/staging','refs/heads/whimwren-train/staging-hosted') then
        payload:=jsonb_set(payload-array['__whimwren_b7_stagingRef'],'{stagingRef}',to_jsonb('refs/heads/whimwren-train/staging'::text))
          ||jsonb_build_object('__whimwren_b7_stagingRef',payload->'stagingRef');
      end if;
      if coalesce(payload->>'generationRefOid','') !~ '^[0-9a-f]{40}$'
        or payload ? 'successorRefOid' and coalesce(payload->>'successorRefOid','') !~ '^[0-9a-f]{40}$'$r$);

  -- 2b. 暂存引用：校验通过后、20261205100000 第 1c 步拼暂存意图之前把真名还原。
  --     锚点是 20261205100000 第 1c 步替换文本的第一行（:823）；还原代码插在它前面，那份替换文本逐字保留（B⑥′ 重入）。
  perform pg_temp.whimwren_b7_patch(v_batch,
    $a$      if payload ? 'stagingBeforeOid' then subject:=subject||jsonb_build_object('stagingBeforeOid',payload->'stagingBeforeOid'); end if;$a$,
    $r$      if payload ? '__whimwren_b7_stagingRef' then
        payload:=jsonb_set(payload-array['__whimwren_b7_stagingRef'],'{stagingRef}',payload->'__whimwren_b7_stagingRef');
      end if;
      if payload ? 'stagingBeforeOid' then subject:=subject||jsonb_build_object('stagingBeforeOid',payload->'stagingBeforeOid'); end if;$r$);

  -- 3a. 检查名白名单（20261023092957:942 → 20261106150000:373-374 之后的 6 名列表）：扩成 9 名。
  perform pg_temp.whimwren_b7_patch(v_publish,
    $a$    or coalesce(data->>'check_name','') not in ('gitleaks','trivy','contract-placement','kooyumi-admission-verified','kooyumi-merge-slot','kooyumi-work-admission')$a$,
    $r$    or coalesce(data->>'check_name','') not in ('gitleaks','trivy','contract-placement','kooyumi-admission-verified','kooyumi-merge-slot','kooyumi-work-admission',
      'whimwren-admission-verified','whimwren-merge-slot','whimwren-work-admission')$r$);

  -- 3b. phase>=4 需要列车租约的检查名（20261106150000:376-377 之后）：新名也认。
  perform pg_temp.whimwren_b7_patch(v_publish,
    $a$  if data->>'check_name' in ('kooyumi-admission-verified','kooyumi-merge-slot','kooyumi-work-admission') and (q.policy->>'phase')::integer>=4 then$a$,
    $r$  if data->>'check_name' in ('kooyumi-admission-verified','kooyumi-merge-slot','kooyumi-work-admission','whimwren-admission-verified','whimwren-merge-slot','whimwren-work-admission') and (q.policy->>'phase')::integer>=4 then$r$);

  -- （20261023092957:1030 与 20261106150000:376-377 是同一个函数体里的同一处守卫，上面的 3b 已一并扩过。）

  -- 3d. CI_OTHER_GREEN_EXISTS 守卫（20261023092957:1035）：新旧 merge-slot 名都认。
  perform pg_temp.whimwren_b7_patch(v_publish,
    $a$  if data->>'check_name'='kooyumi-merge-slot' and$a$,
    $r$  if data->>'check_name' in ('kooyumi-merge-slot','whimwren-merge-slot') and$r$);

  -- 3e. 绿账行记账分支（20261023092957:1047，20261106090000:468,471 之后的原文）：新旧 merge-slot 名都认。
  perform pg_temp.whimwren_b7_patch(v_publish,
    $a$  if k.check_name='kooyumi-merge-slot' then$a$,
    $r$  if k.check_name in ('kooyumi-merge-slot','whimwren-merge-slot') then$r$);

  -- 4. 角色→名推导（20261029050000:45-48）：推导出的旧名只用来校验角色；收到的 check_name ∈ {旧名,对应新名}；
  --    effect_text 用收到的名字（旧名调用方算出的哈希一字不变）。
  perform pg_temp.whimwren_b7_patch(v_identity,
    $a$  check_name:=case j->>'role' when 'work-admission' then 'kooyumi-work-admission'
    when 'gitleaks' then 'gitleaks' when 'trivy' then 'trivy' when 'contract-placement' then 'contract-placement'
    when 'control-admission' then 'kooyumi-admission-verified' when 'control-merge-slot' then 'kooyumi-merge-slot' end;
  if check_name is null or v->>'check_name' is distinct from check_name then return false; end if;$a$,
    $r$  check_name:=case j->>'role' when 'work-admission' then 'kooyumi-work-admission'
    when 'gitleaks' then 'gitleaks' when 'trivy' then 'trivy' when 'contract-placement' then 'contract-placement'
    when 'control-admission' then 'kooyumi-admission-verified' when 'control-merge-slot' then 'kooyumi-merge-slot' end;
  if check_name is null or not (v->>'check_name'=check_name
    or check_name='kooyumi-work-admission' and v->>'check_name'='whimwren-work-admission'
    or check_name='kooyumi-admission-verified' and v->>'check_name'='whimwren-admission-verified'
    or check_name='kooyumi-merge-slot' and v->>'check_name'='whimwren-merge-slot') then return false; end if;
  check_name:=v->>'check_name';$r$);

  -- 5a. 服务端下发名（20261126174100:1632，ci_train_command_v2 publication_begin_independent）：
  --     身份里带新名就发新名（effect_key 也随之按新名算），否则照旧发旧名。
  perform pg_temp.whimwren_b7_patch(v_command,
    $a$    target:=target||jsonb_build_object('checkName','kooyumi-work-admission');$a$,
    $r$    target:=target||jsonb_build_object('checkName',case when payload#>>'{independent_identity,check_name}'='whimwren-work-admission'
      then 'whimwren-work-admission' else 'kooyumi-work-admission' end);$r$);

  -- 5b. 服务端下发名（20261126174100:1894，ci_train_wire_v2 publication_finish/revoke_check/publication_reconcile）：
  --     收据里的 checkName 收旧名也收新名，别的值照旧落旧名。
  perform pg_temp.whimwren_b7_patch(v_wire,
    $a$    check_effect:=check_effect||jsonb_build_object('checkName','kooyumi-work-admission');$a$,
    $r$    check_effect:=check_effect||jsonb_build_object('checkName',case when check_effect->>'checkName' in ('whimwren-work-admission','kooyumi-work-admission')
      then check_effect->>'checkName' else 'kooyumi-work-admission' end);$r$);
end $b7$;

drop function pg_temp.whimwren_b7_patch(text,text,text,integer);
drop function pg_temp.whimwren_b7_pick(text,text);

notify pgrst,'reload schema';
