-- 托管 CI 身份认新环境名 whimwren-admission（任务 489152fa，改名 B4；Owner 规则：先新旧都认，再去掉旧名）。
--
-- 20261206090000_ci_hosted_identity_v1 只认 GitHub 环境 clued-admission。作业 12-16 起在 whimwren-admission
-- 里跑，GitHub 签的 OIDC 里 environment 是新名，所以门总答 environment_mismatch，作业回退去用令牌。
-- 这里让新登记马上用新名，已有的 clued-admission 行和请求照旧有效，等以后的清理再去掉旧名：
--   1. 表检查 ci_hosted_identity_v1_environment_check：environment 是两个名字之一（同名重建）；
--   2. whimwren_private.ci_hosted_resource_ok_v1：资源名 ci-hosted:<repo>/<环境>/<连接> 的环境两个名字都认
--      （只放宽，owner_requests_v1 / owner_grants_v1 已有的旧名行仍然合格）；
--   3. whimwren_private.ci_hosted_identity_apply_v1：登记行的环境取自资源名（新登记即 whimwren-admission），
--      同一仓库再登记时环境跟着更新；
--   4. public.whimwren_ci_hosted_rpc_v1：声明检查两个名字都认，否则照旧记 environment_mismatch；未登记时
--      新开的 Owner 请求资源名用 …/whimwren-admission/…；“Owner 拒绝过这条连接就不再问”同时看新旧两个资源名。
--   5. Owner 确认页上 ci.hosted_identity 的说明（标题、批准后会怎样）和资源类别 ci-hosted 的说明改写新名。
-- 其余一字不动：已登记的那一行、白名单、续期、Owner 请求与拒绝（ci.hosted_identity 永不自动批准、风险高、
-- 只确认一次）、授权与 ACL（CREATE OR REPLACE 保留 ACL、SECURITY DEFINER、search_path）。旧名外壳
-- clued_private.ci_hosted_resource_ok_v1 / ci_hosted_identity_apply_v1、public.clued_ci_hosted_rpc_v1 只是转调新名，自动跟上。
-- 退回：docs/maintenance/rollback/20261225005000_ci_hosted_identity_whimwren_env_v1.rollback.sql。
-- 去掉旧名（另一份迁移）：两处检查和资源名只认 whimwren-admission；旧名的请求、授予行是历史，要么检查容忍历史，要么改写。
--
-- 锚定补丁：替换一段原文（换行先统一成 LF，同 20261224130000），原文不是恰好出现一次就失败。

-- 1. 表检查 -----------------------------------------------------------------------

alter table whimwren_private.ci_hosted_identity_v1 drop constraint ci_hosted_identity_v1_environment_check;
alter table whimwren_private.ci_hosted_identity_v1 add constraint ci_hosted_identity_v1_environment_check
  check (environment in ('clued-admission','whimwren-admission'));

-- 2-4. 资源名、登记写入、门 ---------------------------------------------------------

do $patch$
declare x record; def text;
begin
  for x in select * from (values
    (1,'whimwren_private.ci_hosted_resource_ok_v1(text)',
     $a$'^ci-hosted:[1-9][0-9]{0,14}/clued-admission/[0-9a-f]{8}$a$,
     $r$'^ci-hosted:[1-9][0-9]{0,14}/(clued|whimwren)-admission/[0-9a-f]{8}$r$),
    (2,'whimwren_private.ci_hosted_identity_apply_v1(uuid,uuid)',
     $a$values(v_repo,'clued-admission',p_owner,$a$,
     $r$values(v_repo,v_parts[2],p_owner,$r$),
    (3,'whimwren_private.ci_hosted_identity_apply_v1(uuid,uuid)',
     $a$on conflict (repository_id) do update set user_id=excluded.user_id,$a$,
     $r$on conflict (repository_id) do update set environment=excluded.environment,user_id=excluded.user_id,$r$),
    (4,'public.whimwren_ci_hosted_rpc_v1(jsonb,text,jsonb)',
     $a$if p_claims->>'environment' is distinct from 'clued-admission' then$a$,
     $r$if coalesce(p_claims->>'environment','') not in ('clued-admission','whimwren-admission') then$r$),
    (5,'public.whimwren_ci_hosted_rpc_v1(jsonb,text,jsonb)',
     $a$v_resource:='ci-hosted:'||v_repo::text||'/clued-admission/'||v_anchor.id::text;$a$,
     $r$v_resource:='ci-hosted:'||v_repo::text||'/whimwren-admission/'||v_anchor.id::text;$r$),
    (6,'public.whimwren_ci_hosted_rpc_v1(jsonb,text,jsonb)',
     $a$and r.action='ci.hosted_identity' and r.resources=array[v_resource]$a$,
     $r$and r.action='ci.hosted_identity'
        and r.resources in (array[v_resource],array[replace(v_resource,'/whimwren-admission/','/clued-admission/')])$r$)
  ) v(n,sig,anchor,replacement) order by n loop
    def:=replace(pg_get_functiondef(x.sig::regprocedure),E'\r\n',E'\n');
    if (length(def)-length(replace(def,x.anchor,'')))/length(x.anchor)<>1 then
      raise exception 'ci_hosted_identity_whimwren_env_anchor_mismatch: % [%]',x.sig,x.anchor; end if;
    execute replace(def,x.anchor,x.replacement);
  end loop;
end $patch$;

-- 5. Owner 确认页和资源类别说明里的环境名 ------------------------------------------------
-- 上线后 Owner 要在确认页批一次新的 ci.hosted_identity 请求，页面上的说明（标题、批准后会怎样）跟着写新名；
-- 资源类别 ci-hosted 的说明写新名并注明旧名照认。只换这一个词，原文里恰好出现一次，否则失败。

do $text$
declare v_rows integer;
begin
  update whimwren_private.owner_grant_actions
    set title=replace(title,'本仓库 clued-admission 环境','本仓库 whimwren-admission 环境'),
        if_approved=replace(if_approved,'本仓库 clued-admission 环境','本仓库 whimwren-admission 环境')
    where action='ci.hosted_identity'
      and (char_length(title)-char_length(replace(title,'clued-admission','')))/char_length('clued-admission')=1
      and title like '%本仓库 clued-admission 环境%'
      and (char_length(if_approved)-char_length(replace(if_approved,'clued-admission','')))/char_length('clued-admission')=1
      and if_approved like '本仓库 clued-admission 环境%';
  get diagnostics v_rows=row_count;
  if v_rows<>1 then raise exception 'ci_hosted_identity_whimwren_env_text_mismatch: owner_grant_actions'; end if;
  update whimwren_private.work_claim_resource_kinds
    set note='ci-hosted:<repository id>/whimwren-admission/<anchor connection id> (clued-admission still accepted); '
      ||'GitHub-hosted jobs of one repository environment act as that connection'
    where kind='ci-hosted'
      and note='ci-hosted:<repository id>/clued-admission/<anchor connection id>; GitHub-hosted jobs of one repository environment act as that connection';
  get diagnostics v_rows=row_count;
  if v_rows<>1 then raise exception 'ci_hosted_identity_whimwren_env_text_mismatch: work_claim_resource_kinds'; end if;
end $text$;

notify pgrst,'reload schema';
