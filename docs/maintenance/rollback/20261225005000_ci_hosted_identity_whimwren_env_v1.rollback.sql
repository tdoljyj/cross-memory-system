-- 退回 apps/whimwren-cloud/supabase/migrations/20261225005000_ci_hosted_identity_whimwren_env_v1.sql。
-- 不是迁移文件，不在 migrations 目录里，发布流程不会自己跑它；要退回时由 Owner 批准后单独执行一次（整份一个事务）。
-- 把四处改动按原文逐字恢复（函数定义与迁移前字节相同）：表检查只认 clued-admission；资源名只认 …/clued-admission/…；
-- 登记写入固定写 clued-admission、再登记不改环境；门的声明检查只认 clued-admission、新请求用旧资源名、拒绝只看旧资源名。
-- Owner 确认页上 ci.hosted_identity 的说明和资源类别 ci-hosted 的说明也逐字恢复旧文。
-- 退回后 whimwren-admission 里的作业重新答 environment_mismatch，回退去用令牌（和迁移前一样）。
--
-- 拒绝退回：只要还有任何一行用了新名——登记行 environment<>'clued-admission'，或 ci.hosted_identity 的 Owner 请求 /
-- 授予的资源名不是 …/clued-admission/…。那些行在旧检查下不合格，退回后对它们的任何更新（比如请求到期清扫）都会报错。
-- 这时不要退回，也不要删改那些行（它们是 Owner 确认的审计历史）。要停用托管身份，写一份前进迁移：只把门的声明检查
-- 改回不放行（作业回退用令牌），表检查、资源名检查保持新旧都认；或者由 Owner 吊销锚定连接。

begin;

lock table whimwren_private.ci_hosted_identity_v1, whimwren_private.owner_requests_v1, whimwren_private.owner_grants_v1
  in share row exclusive mode;

do $guard$
begin
  if exists(select 1 from whimwren_private.ci_hosted_identity_v1 where environment<>'clued-admission')
      or exists(select 1 from whimwren_private.owner_requests_v1 where action='ci.hosted_identity'
        and not exists(select 1 from unnest(resources) u where u ~ '^ci-hosted:[1-9][0-9]{0,14}/clued-admission/'))
      or exists(select 1 from whimwren_private.owner_grants_v1 where action='ci.hosted_identity'
        and not exists(select 1 from unnest(resources) u where u ~ '^ci-hosted:[1-9][0-9]{0,14}/clued-admission/')) then
    raise exception 'ci_hosted_identity_whimwren_env_rollback_refused: a registration, request or grant uses whimwren-admission'; end if;
end $guard$;

alter table whimwren_private.ci_hosted_identity_v1 drop constraint ci_hosted_identity_v1_environment_check;
alter table whimwren_private.ci_hosted_identity_v1 add constraint ci_hosted_identity_v1_environment_check
  check (environment='clued-admission');

-- 与迁移同样的锚定补丁，方向相反、顺序相反。
do $patch$
declare x record; def text;
begin
  for x in select * from (values
    (6,'public.whimwren_ci_hosted_rpc_v1(jsonb,text,jsonb)',
     $a$and r.action='ci.hosted_identity'
        and r.resources in (array[v_resource],array[replace(v_resource,'/whimwren-admission/','/clued-admission/')])$a$,
     $r$and r.action='ci.hosted_identity' and r.resources=array[v_resource]$r$),
    (5,'public.whimwren_ci_hosted_rpc_v1(jsonb,text,jsonb)',
     $a$v_resource:='ci-hosted:'||v_repo::text||'/whimwren-admission/'||v_anchor.id::text;$a$,
     $r$v_resource:='ci-hosted:'||v_repo::text||'/clued-admission/'||v_anchor.id::text;$r$),
    (4,'public.whimwren_ci_hosted_rpc_v1(jsonb,text,jsonb)',
     $a$if coalesce(p_claims->>'environment','') not in ('clued-admission','whimwren-admission') then$a$,
     $r$if p_claims->>'environment' is distinct from 'clued-admission' then$r$),
    (3,'whimwren_private.ci_hosted_identity_apply_v1(uuid,uuid)',
     $a$on conflict (repository_id) do update set environment=excluded.environment,user_id=excluded.user_id,$a$,
     $r$on conflict (repository_id) do update set user_id=excluded.user_id,$r$),
    (2,'whimwren_private.ci_hosted_identity_apply_v1(uuid,uuid)',
     $a$values(v_repo,v_parts[2],p_owner,$a$,
     $r$values(v_repo,'clued-admission',p_owner,$r$),
    (1,'whimwren_private.ci_hosted_resource_ok_v1(text)',
     $a$'^ci-hosted:[1-9][0-9]{0,14}/(clued|whimwren)-admission/[0-9a-f]{8}$a$,
     $r$'^ci-hosted:[1-9][0-9]{0,14}/clued-admission/[0-9a-f]{8}$r$)
  ) v(n,sig,anchor,replacement) order by n desc loop
    def:=replace(pg_get_functiondef(x.sig::regprocedure),E'\r\n',E'\n');
    if (length(def)-length(replace(def,x.anchor,'')))/length(x.anchor)<>1 then
      raise exception 'ci_hosted_identity_whimwren_env_rollback_anchor_mismatch: % [%]',x.sig,x.anchor; end if;
    execute replace(def,x.anchor,x.replacement);
  end loop;
end $patch$;

-- 说明文字逐字恢复（迁移第 5 步的反向）。
do $text$
declare v_rows integer;
begin
  update whimwren_private.owner_grant_actions
    set title=replace(title,'本仓库 whimwren-admission 环境','本仓库 clued-admission 环境'),
        if_approved=replace(if_approved,'本仓库 whimwren-admission 环境','本仓库 clued-admission 环境')
    where action='ci.hosted_identity'
      and (char_length(title)-char_length(replace(title,'whimwren-admission','')))/char_length('whimwren-admission')=1
      and title like '%本仓库 whimwren-admission 环境%'
      and (char_length(if_approved)-char_length(replace(if_approved,'whimwren-admission','')))/char_length('whimwren-admission')=1
      and if_approved like '本仓库 whimwren-admission 环境%';
  get diagnostics v_rows=row_count;
  if v_rows<>1 then raise exception 'ci_hosted_identity_whimwren_env_rollback_text_mismatch: owner_grant_actions'; end if;
  update whimwren_private.work_claim_resource_kinds
    set note='ci-hosted:<repository id>/clued-admission/<anchor connection id>; GitHub-hosted jobs of one repository environment act as that connection'
    where kind='ci-hosted'
      and note='ci-hosted:<repository id>/whimwren-admission/<anchor connection id> (clued-admission still accepted); '
        ||'GitHub-hosted jobs of one repository environment act as that connection';
  get diagnostics v_rows=row_count;
  if v_rows<>1 then raise exception 'ci_hosted_identity_whimwren_env_rollback_text_mismatch: work_claim_resource_kinds'; end if;
end $text$;

notify pgrst,'reload schema';

commit;
