-- clued-release: breaking 删 fleet_package_generation_v1(text)/fleet_package_version_v1(numeric)：仓库内已无调用者，两台线上节点均装 g20261213050845 且证据全为 schemaVersion 2，最新封存代契约回放对本树零跳过；证据校验同迁移起只收 schemaVersion 2
-- 清理：删证据 schemaVersion 1 的接受分支与随之无用的旧版本数字函数（任务 b886f783 PR-G，PLAN-version-naming-20261212-v3 §6 S6、§8 PR-G）。
-- 清零前置（2026-12-13 06:30 北京时间核过）：两台在班节点都已装上 g20261213050845、证据全是 schemaVersion 2，fleet_version_prefix_v1() 返回 'v'；
-- 节点端的 v1 读写与旧键兼容读在同一提交里删除，不再有 schemaVersion 1 的发送方。这条迁移让服务端也不再收：
--   ① fleet_delivery_evidence_ok_v1 只认 schemaVersion 2：v1 整条拒（含数字副本 packageGeneration）；v2 里本机升级序号仍收
--      installGeneration 或 upgradeOrdinal 二者恰有其一（节点线上键名本任务不改，不在清理范围）。
--   ② fleet_node_package_at_v1（节点持有哪个版本的唯一判定）只读 packageVersion 的比较键，不再有数字副本一路；
--      已存的 v1 证据行不再被认作持有版本（读成“没有版本证据”，按封存来源唯一匹配的老办法判定）。
--   ③ ci_train_fleet_v1 不再输出旧数字键 generation（页面早已读 version）。
--   ④ 通知标题统一写“版本 <标签>”，不再有“通用节点包”一支；g 串仍经 fleet_package_label_v1 转成人读时间，v 串原样。
--   ⑤ drop 旧函数 fleet_package_generation_v1(text)、fleet_package_version_v1(numeric)：收尾自检保证库里再没有函数体引用它们。
-- fleet_version_order_v1 不动：库里已存的 g 串仍要比较。已存的证据行与封存行都不改。
-- 做法：函数整体 create or replace（签名与权限不变，下面再撤一遍）；通知函数用锚点补丁，锚点必须恰好出现一次，否则整条迁移失败。

create or replace function clued_private.fleet_delivery_evidence_ok_v1(e jsonb)
returns boolean language plpgsql immutable set search_path='' as $$
declare field text; extra jsonb;
begin
  if jsonb_typeof(e) is distinct from 'object' or octet_length(e::text)>4096 then return false; end if;
  if e->'schemaVersion' is distinct from '2'::jsonb then return false; end if;
  -- 先算多出来的键再比较：plpgsql 的 if 把表达式切在第一个 then，case 里的 then 会把它截断。
  extra:=e-'schemaVersion'-'nodeId'-'bindingGeneration'
        -'installReceiptSha256'-'windowsSourceSha256'-'linuxSourceSha256'-'linuxObservedAt'-'brokerObservedAt'
        -'upgraderSha256'-'linuxToolSha256'-'supervisorSourceSha256'-'sourceRefsSha256'-'brokerEvidenceSha256'
        -'linuxFactsSha256'-'linuxReady'-'linuxConsistent'-'acl'-'connectionCarry'-'operations'-'processClearance'
        -'packageVersion'-'installGeneration'-'upgradeOrdinal';
  if extra<>'{}'::jsonb
      or coalesce(e->>'nodeId','') !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
    return false;
  end if;
  -- packageVersion 必须在场；是字符串就必须是版本串（v 加 14 位时间戳，或旧 g 串），旧日期 tag 不收；null 是读不出。
  if not e?'packageVersion' or (e?'installGeneration')=(e?'upgradeOrdinal') then return false; end if;
  if e->'packageVersion' is distinct from 'null'::jsonb
    and (jsonb_typeof(e->'packageVersion') is distinct from 'string'
      or clued_private.fleet_version_order_v1(e->>'packageVersion') is null) then return false; end if;
  foreach field in array array['bindingGeneration','installGeneration','upgradeOrdinal'] loop
    if e?field and (jsonb_typeof(e->field) is distinct from 'number' or e->>field !~ '^[1-9][0-9]{0,14}$') then return false; end if;
  end loop;
  if jsonb_typeof(e->'bindingGeneration') is distinct from 'number' then return false; end if;
  foreach field in array array['installReceiptSha256','windowsSourceSha256','linuxSourceSha256','upgraderSha256','linuxToolSha256',
    'supervisorSourceSha256','sourceRefsSha256','brokerEvidenceSha256','linuxFactsSha256'] loop
    if (field not in ('upgraderSha256','linuxToolSha256','supervisorSourceSha256','sourceRefsSha256') or e->field is distinct from 'null'::jsonb)
      and (jsonb_typeof(e->field) is distinct from 'string' or e->>field !~ '^[0-9a-f]{64}$') then return false; end if;
  end loop;
  foreach field in array array['brokerObservedAt','linuxObservedAt'] loop
    if jsonb_typeof(e->field) is distinct from 'string' or e->>field !~ '^[0-9T:.Z+-]{20,40}$' then return false; end if;
  end loop;
  foreach field in array array['linuxReady','linuxConsistent','acl','connectionCarry','operations','processClearance'] loop
    if coalesce(jsonb_typeof(e->field),'') not in ('boolean','null') then return false; end if;
  end loop;
  return true;
end $$;
revoke all on function clued_private.fleet_delivery_evidence_ok_v1(jsonb) from public,anon,authenticated,service_role,clued_worker_gateway;

-- 节点持有的版本：证据里的版本只来自 packageVersion 的比较键；封存里没有这个版本时 version 原样给证据里的串。
create or replace function clued_private.fleet_node_package_at_v1(u uuid, node uuid, preview_revoke uuid)
returns jsonb language sql stable set search_path='' as $$
  with seals as materialized (select * from clued_private.fleet_seals_v1(u,preview_revoke)),
  live as (
    select l.reported_source_sha256 as source,l.last_heartbeat_at,
      clued_private.fleet_version_order_v1(e.evidence->>'packageVersion')::text as held_order,
      e.evidence->>'packageVersion' as package_version,
      e.evidence->>'linuxSourceSha256'=l.reported_source_sha256 as linux_matches,
      coalesce(m.state,'available') as maintenance
    from clued_private.ci_nodes_v1 n
    left join clued_private.ci_node_liveness_v1 l using(user_id,node_id)
    left join clued_private.fleet_node_delivery_evidence_v1 e on e.node_id=n.node_id and e.user_id=u
      and e.registration_version=n.version and e.binding_generation=n.binding_generation
      and e.heartbeat_sequence=l.heartbeat_sequence and e.observed_at=l.last_heartbeat_at
      and e.evidence->>'windowsSourceSha256'=l.reported_source_sha256
    left join clued_private.fleet_maintenance_v1 m on m.node_id=n.node_id and m.user_id=u
      and m.binding_generation=n.binding_generation and m.state<>'returned'
    where n.node_id=node and n.user_id=u and n.revoked_at is null and n.state not in ('retired','revoked')
  ), matched as (
    select s.* from seals s,live l where s.source=l.source and l.linux_matches is not false and
      (case when l.held_order is not null then l.linux_matches and clued_private.fleet_version_order_v1(s.version)::text=l.held_order
       else (select count(*) from seals a where a.source=l.source)=1 end)
  ), unique_match as (select * from matched where (select count(*) from matched)=1)
  select jsonb_build_object('classification',case when not clued_private.fleet_sealed_rule_active_v1(u,preview_revoke) then 'legacy'
    when l.source is null then 'unknown' else coalesce(s.classification,'outside') end,
    'grantId',s.grant_id,'source',l.source,'maintenance',coalesce(l.maintenance,'available'),'heartbeatAt',l.last_heartbeat_at,
    'revoked',coalesce(s.classification='revoked',case when l.held_order is null and l.linux_matches is not false
      then (select bool_and(a.classification='revoked') from seals a where a.source=l.source) end,false),
    'version',coalesce(s.version,case when l.linux_matches and l.held_order ~ '^[1-9][0-9]*$' then l.package_version end))
  from (values (1)) d(i) left join live l on true left join unique_match s on true
$$;
revoke all on function clued_private.fleet_node_package_at_v1(uuid,uuid,uuid) from public,anon,authenticated,service_role,clued_worker_gateway;

-- 合并排队页的节点行：不再输出旧数字键 generation，只留 version 文本。
create or replace function clued_private.ci_train_fleet_v1(u uuid,p uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('name',f.name,'project_id',f.project_id,'status',f.status,
      'in_shift',f.status='in_shift','heartbeat_at',f.last_heartbeat_at,'silent',not clued_private.ci_node_live_v1(f.node_id),
      'version',to_jsonb(f.version),'selfcheck_at',f.selfcheck_at) order by f.name,f.node_id),'[]'::jsonb)
  from (
    select n.node_id,n.project_id,n.name,l.last_heartbeat_at,
      nullif(held.version,'') version,
      case when jsonb_typeof(e.runtime->'selfcheckAt')='string' then e.runtime->>'selfcheckAt' end selfcheck_at,
      case when m.state in ('delisted','repair') then 'delisted'
        when n.state='pending' then 'not_installed'
        when n.state='active' and n.qualification_source is not null then 'in_shift'
        else 'off' end status
    from clued_private.ci_nodes_v1 n
    cross join lateral (select clued_private.fleet_node_package_v1(n.user_id,n.node_id)->>'version' as version) held
    left join clued_private.ci_node_liveness_v1 l on l.node_id=n.node_id and l.user_id=n.user_id
    left join clued_private.fleet_node_delivery_evidence_v1 e on e.node_id=n.node_id and e.user_id=n.user_id
    left join clued_private.fleet_maintenance_v1 m on m.node_id=n.node_id and m.user_id=n.user_id
      and m.binding_generation=n.binding_generation
    where n.user_id=u and (p is null or n.project_id=p) and n.state not in ('retired','revoked') and n.revoked_at is null
      and not clued_private.ci_train_is_executor_v1(n.node_id)
  ) f
$$;
revoke all on function clued_private.ci_train_fleet_v1(uuid,uuid) from public,anon,authenticated,service_role,clued_worker_gateway;

-- 通知标题：fleet.accept 一律写“版本 <标签>”。v 串经 fleet_package_label_v1 原样返回，与页面 app/confirm/[id]/page.tsx 的“版本 <v 串>”一个字不差。
create function pg_temp.fleet_drop_patch(sig regprocedure,anchor text,replacement text) returns void
language plpgsql set search_path='' as $$
declare body text:=pg_get_functiondef(sig);
begin
  if length(body)-length(replace(body,anchor,''))<>length(anchor) then
    raise exception 'fleet_drop_v1_anchor_mismatch: % (%)',sig,left(anchor,96); end if;
  execute replace(body,anchor,replacement);
end $$;

select pg_temp.fleet_drop_patch('clued_private.owner_request_notice_v1(clued_private.owner_requests_v1)',
  $a$case when left(p.parts[2],1)='v' and clued_private.fleet_version_order_v1(p.parts[2]) is not null
          then '版本 '||p.parts[2]
          else '通用节点包 '||coalesce(clued_private.fleet_package_label_v1(p.parts[2]),p.parts[2]) end$a$,
  $r$'版本 '||coalesce(clued_private.fleet_package_label_v1(p.parts[2]),p.parts[2])$r$);

drop function pg_temp.fleet_drop_patch(regprocedure,text,text);

-- 收尾自检：库里不得再有任何函数体引用这两个旧函数，否则 drop 之后那处会在运行时才报错。漏改一处，这里整条迁移失败。
do $$
declare bad text;
begin
  select string_agg(p.oid::regprocedure::text,', ' order by p.oid::regprocedure::text) into bad
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname not in ('pg_catalog','information_schema') and n.nspname not like 'pg\_%'
    and (p.prosrc like '%fleet_package_generation_v1%' or p.prosrc like '%fleet_package_version_v1%')
    and p.oid not in ('clued_private.fleet_package_generation_v1(text)'::regprocedure,'clued_private.fleet_package_version_v1(numeric)'::regprocedure);
  if bad is not null then
    raise exception 'fleet_drop_v1_still_referenced: %',bad; end if;
end $$;

drop function clued_private.fleet_package_generation_v1(text);
drop function clued_private.fleet_package_version_v1(numeric);
