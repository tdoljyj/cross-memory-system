-- 通用节点包的文案按包名显示（任务 d8cca54f，PLAN-d8cca54f-generation-wording-20261208 §2.3）。
-- 1. 包名 → 人读的文字只在一处：clued_private.fleet_package_label_v1(text)。输出与节点侧
--    work/independent-ci-resident-v1/src/selfcheck.mjs 的 packageLabelOf、合并队列页 train-view.ts 的
--    packageLabelOf 一字不差：时间戳包写北京时间，旧号写原名。不是包名（fleet_package_generation_v1=0）
--    返回 null，由调用方决定退回原样；这个函数只负责把包名转成显示文字，库里别处“包名 → 文字”也用它。
-- 2. owner_request_notice_v1 整体重建（签名、stable security definer set search_path='' 与其余四句话
--    照抄 20261206100000 第 62-78 行），只把 fleet.accept 分支的 what 换成包名：时间戳包不再拼成
--    “第 20261207224814 代通用节点包”。create or replace 保留原有权限，不必重新 revoke。
-- 3. 新函数照 20261205030000:22-24 的写法对 API 角色与 Worker 网关全部 revoke。
-- 只换函数、不搬数据、不改表；返回类型不变，是非 breaking 迁移，也不登记进 rollout/fleet/release-migrations.json。

create function clued_private.fleet_package_label_v1(p_version text) returns text
language sql immutable set search_path='' as $$
  select case when clued_private.fleet_package_generation_v1(p_version)=0 then null
    when char_length(p_version)<12 then p_version
    else substr(p_version,2,char_length(p_version)-11)||'-'||substr(t,1,2)||'-'||substr(t,3,2)||' '
      ||substr(t,5,2)||':'||substr(t,7,2)||':'||substr(t,9,2)||'（北京时间）' end
  from (select right(p_version,10) t) s
$$;
revoke all on function clued_private.fleet_package_label_v1(text)
  from public,anon,authenticated,service_role,clued_worker_gateway;

create or replace function clued_private.owner_request_notice_v1(r clued_private.owner_requests_v1) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object(
    'what',case when r.action='fleet.accept' and p.parts is not null then
        '通用节点包 '||coalesce(clued_private.fleet_package_label_v1(p.parts[2]),p.parts[2])
        ||case when r.subject->>'commit' is not null then '，从 main '||left(r.subject->>'commit',8)||' 打的' else '' end
      else a.title||'：'||r.resources[1]
        ||case when cardinality(r.resources)>1 then ' 等 '||cardinality(r.resources)::text||' 项' else '' end end,
    'why',a.owner_why,'if_approved',a.if_approved,'if_ignored',a.if_ignored,
    'confirm_path','/confirm/'||r.id::text,'expires_at',r.expires_at,
    'expires_text','北京时间 '||to_char((r.expires_at at time zone 'UTC')+interval '8 hours','YYYY-MM-DD HH24:MI')||' 前有效')
  from clued_private.owner_grant_actions a
    cross join (select clued_private.fleet_accept_parts_v1(r.resources[1]) parts) p
  where a.action=r.action
$$;
