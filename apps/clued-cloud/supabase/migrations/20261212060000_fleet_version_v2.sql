-- 服务端双收节点版本串 g 与 v（任务 b886f783 PR-A，PLAN-version-naming-20261212-v3 §1.4、§3、§4.2、§7 第 1 步）。
-- 节点版本串将从 g<时间戳> 改成 v<北京时间 YYYYMMDDHHmmss>：服务端先同时接受新旧两种证据，节点和发布端才能再换。只加不删：
--   ① 心跳证据 schemaVersion 2：packageVersion（字符串：v 加 14 位时间戳，或旧 g 串；null 表示节点读不出）、upgradeOrdinal（本机升级序号，
--      数字）。过渡期 v2 也收旧键名 installGeneration，二者恰有其一；schemaVersion 1（packageGeneration、installGeneration）照收，两版字段不混。
--   ② fleet_version_order_v1(text)：版本串的比较键（numeric），g、v 两类同一把尺：g000040 < g20261212131941 < v20261213093000；
--      g0000NN 取 NN，g<时间戳>、v<时间戳>取数字主体；旧日期 tag（fleet-node-2026.11.13-<hex>）与任何非版本串没有键（null）。
--   ③ fleet_version_prefix_v1()：发布端下一次该发什么前缀。每台在班节点的最新证据都是 schemaVersion 2 才 'v'，有一台是 1（或还没有证据）即 'g'。
--   ④ ci_train_fleet_v1 在原 generation 之外多输出 version 文本（取唯一判定 fleet_node_package_v1 的 version），合并排队页直接显示它。
--   ⑤ fleet_node_package_at_v1（节点持有哪个版本的唯一判定）读 v2 证据：packageVersion 当证据里的版本，按比较键与封存版本对上，
--      封存里没有这个版本时 version 原样给证据里的串（不再经数字拼回 g）。
-- 旧函数（fleet_package_generation_v1、fleet_package_version_v1）不动，清理阶段再删。

create function clued_private.fleet_version_order_v1(p_version text)
returns numeric language sql immutable set search_path='' as $$
  select case
    when p_version ~ '^v[1-9][0-9]{3}(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])(?:[01][0-9]|2[0-3])[0-5][0-9][0-5][0-9]$'
      or p_version ~ '^g(?:(?!000000)[0-9]{6}|[1-9][0-9]*(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])(?:[01][0-9]|2[0-3])[0-5][0-9][0-5][0-9])$'
    then substr(p_version,2)::numeric end
$$;

-- 在班节点 = 登记状态 active 或 draining、未撤销、不是托管执行者。没有证据的在班节点证明不了自己读得懂 v，按 g。
-- 证据只认与节点行同一登记版本、同一登记代次的（与 fleet_node_package_at_v1 同一核法）：重装续期后新心跳未到，旧证据不算数。
create function clued_private.fleet_version_prefix_v1()
returns text language sql stable set search_path='' as $$
  with fleet as (
    select n.node_id,n.user_id,n.version,n.binding_generation from clued_private.ci_nodes_v1 n
    where n.state in ('active','draining') and n.revoked_at is null and not clued_private.ci_train_is_executor_v1(n.node_id))
  select case when exists(select 1 from fleet)
      and not exists(select 1 from fleet f
        left join clued_private.fleet_node_delivery_evidence_v1 e on e.node_id=f.node_id and e.user_id=f.user_id
          and e.registration_version=f.version and e.binding_generation=f.binding_generation
        where e.evidence->'schemaVersion' is distinct from '2'::jsonb)
    then 'v' else 'g' end
$$;

revoke all on function clued_private.fleet_version_order_v1(text),clued_private.fleet_version_prefix_v1()
  from public,anon,authenticated,service_role,clued_worker_gateway;

-- 心跳证据：schemaVersion 1 与 2 各收各的字段。其余字段两版相同，判定与 20261127120000、20261205030000 一字不差。
create or replace function clued_private.fleet_delivery_evidence_ok_v1(e jsonb)
returns boolean language plpgsql immutable set search_path='' as $$
declare field text; v jsonb; extra jsonb;
begin
  if jsonb_typeof(e) is distinct from 'object' or octet_length(e::text)>4096 then return false; end if;
  v:=e->'schemaVersion';
  if v is distinct from '1'::jsonb and v is distinct from '2'::jsonb then return false; end if;
  -- 先算多出来的键再比较：plpgsql 的 if 把表达式切在第一个 then，case 里的 then 会把它截断。
  extra:=e-'schemaVersion'-'nodeId'-'bindingGeneration'
        -'installReceiptSha256'-'windowsSourceSha256'-'linuxSourceSha256'-'linuxObservedAt'-'brokerObservedAt'
        -'upgraderSha256'-'linuxToolSha256'-'supervisorSourceSha256'-'sourceRefsSha256'-'brokerEvidenceSha256'
        -'linuxFactsSha256'-'linuxReady'-'linuxConsistent'-'acl'-'connectionCarry'-'operations'-'processClearance'
        -case when v='1'::jsonb then 'packageGeneration' else 'packageVersion' end
        -'installGeneration'-'upgradeOrdinal';
  if extra<>'{}'::jsonb
      or coalesce(e->>'nodeId','') !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
    return false;
  end if;
  if v='1'::jsonb then
    if e?'packageVersion' or e?'upgradeOrdinal' then return false; end if;
    foreach field in array array['bindingGeneration','installGeneration','packageGeneration'] loop
      if (field<>'packageGeneration' or e->field is distinct from 'null'::jsonb)
        and (jsonb_typeof(e->field) is distinct from 'number' or e->>field !~ '^[1-9][0-9]{0,14}$')
        and (field<>'packageGeneration' or jsonb_typeof(e->field) is distinct from 'string' or e->>field !~ '^[1-9][0-9]{15,}$')
        then return false; end if;
    end loop;
  else
    -- v2：packageVersion 必须在场；是字符串就必须是版本串（v 加 14 位时间戳，或旧 g 串），旧日期 tag 不收；null 是读不出。
    if e?'packageGeneration' or not e?'packageVersion' or (e?'installGeneration')=(e?'upgradeOrdinal') then return false; end if;
    if e->'packageVersion' is distinct from 'null'::jsonb
      and (jsonb_typeof(e->'packageVersion') is distinct from 'string'
        or clued_private.fleet_version_order_v1(e->>'packageVersion') is null) then return false; end if;
    foreach field in array array['bindingGeneration','installGeneration','upgradeOrdinal'] loop
      if e?field and (jsonb_typeof(e->field) is distinct from 'number' or e->>field !~ '^[1-9][0-9]{0,14}$') then return false; end if;
    end loop;
    if jsonb_typeof(e->'bindingGeneration') is distinct from 'number' then return false; end if;
  end if;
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

-- 与 20261205030000 同一手法：签名、权限和其余判定都不动；锚点必须恰好出现一次。
create function pg_temp.fleet_version_patch(sig regprocedure,anchor text,replacement text) returns void
language plpgsql set search_path='' as $$
declare body text:=pg_get_functiondef(sig);
begin
  if length(body)-length(replace(body,anchor,''))<>length(anchor) then
    raise exception 'fleet_version_patch_anchor_mismatch: % (%)',sig,left(anchor,96); end if;
  execute replace(body,anchor,replacement);
end $$;

-- 节点持有的版本：v2 证据没有 packageGeneration，由 packageVersion 的比较键当“证据里的版本”；与封存版本比的也是比较键（g、v 同一把尺）。
select pg_temp.fleet_version_patch('clued_private.fleet_node_package_at_v1(uuid,uuid,uuid)',
  $a$e.evidence->>'packageGeneration' as generation,$a$,
  $r$coalesce(e.evidence->>'packageGeneration',clued_private.fleet_version_order_v1(e.evidence->>'packageVersion')::text) as generation,
      e.evidence->>'packageVersion' as package_version,$r$);
select pg_temp.fleet_version_patch('clued_private.fleet_node_package_at_v1(uuid,uuid,uuid)',
  $a$clued_private.fleet_package_generation_v1(s.version)::text=l.generation$a$,
  $r$clued_private.fleet_version_order_v1(s.version)::text=l.generation$r$);
select pg_temp.fleet_version_patch('clued_private.fleet_node_package_at_v1(uuid,uuid,uuid)',
  $a$then clued_private.fleet_package_version_v1(l.generation::numeric)$a$,
  $r$then coalesce(l.package_version,clued_private.fleet_package_version_v1(l.generation::numeric))$r$);

-- 合并排队页的节点行：原字段（含 generation）不动，多一个 version 文本。版本只算一次（fleet_node_package_v1 取一次）。
create or replace function clued_private.ci_train_fleet_v1(u uuid,p uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('name',f.name,'project_id',f.project_id,'status',f.status,
      'in_shift',f.status='in_shift','heartbeat_at',f.last_heartbeat_at,'silent',not clued_private.ci_node_live_v1(f.node_id),
      'generation',case when f.generation>=1e15 then to_jsonb(f.generation::text) else to_jsonb(f.generation) end,
      'version',to_jsonb(f.version),'selfcheck_at',f.selfcheck_at) order by f.name,f.node_id),'[]'::jsonb)
  from (
    select n.node_id,n.project_id,n.name,l.last_heartbeat_at,
      nullif(clued_private.fleet_package_generation_v1(held.version),0) generation,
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

drop function pg_temp.fleet_version_patch(regprocedure,text,text);
