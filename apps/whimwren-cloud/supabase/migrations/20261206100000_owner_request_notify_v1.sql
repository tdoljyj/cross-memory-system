-- Owner 确认请求的通知（设计 D:/w/tmp/PLAN-owner-confirm-notify-20261205.md §2.1；
-- 逐字改法 D:/w/tmp/PLAN-owner-confirm-notify-20261205-db-edits.md）。
-- 1. 文案单一来源：每个动作三句话（为什么只能 Owner 点、点了会怎样、不点会怎样），缺一句插不进。
-- 2. 按请求的事实：请求表加 subject；fleet.accept 的门收 main 提交（commit），写进它开出或找到的请求。
-- 3. 五件事一个函数：owner_request_notice_v1(r)，到期时间按北京时间写成文字。
-- 4. 设备、送达、VAPID 三张私有表。
-- 5. 接口：Owner 登录会话开关设备、读公钥与已开设备数；Worker 网关取待通知、回报送达。
--    “待通知”按请求表算：待确认、未过期、Owner 有设备、没送达过。任何门写下的请求都在里面。
-- 6. 读回：owner_request_public_v1 加 notice、notified_at；接受门的匿名读另开 clued_fleet_accept_notice_v1。
-- 7. 开出即唤醒：新请求以待确认状态提交时，库自己的触发器（pg_net）向 Worker 发一个空的 POST；*/10 那一拍兜底。
-- 不改 clued_private.fleet_accept_answer_v1（上一代测试逐键核它的回答），不改 public.clued_worker_due_v1
-- （Worker 逐键读它）。

-- 1. 每个动作的三句话 -------------------------------------------------------------------------

alter table clued_private.owner_grant_actions add column owner_why text, add column if_approved text,
  add column if_ignored text;
update clued_private.owner_grant_actions a set owner_why=v.owner_why,if_approved=v.if_approved,if_ignored=v.if_ignored
from (values
  ('release.production','生产发布会改动线上服务，只能由 Owner 决定','发布工作流把所列提交部署到生产',
    '发布工作流一直等待，生产保持现状；请求过期后要重新发起'),
  ('migration.production','迁移会改生产库，只能由 Owner 决定','发布工作流先加密备份，再把所列迁移应用到生产库',
    '生产库保持现状，依赖这次迁移的发布一直等待；请求过期后要重新发起'),
  ('work_claim.extra_claims','这个 Task 今天的认领次数已到上限，再认领要 Owner 放行','发起的代理可以再认领所列 Task',
    '这个 Task 今天不能再被认领，次日额度恢复'),
  ('connection.permission','加权限会扩大这个连接能做的事，只能由 Owner 决定','发起请求的连接获得所列权限',
    '连接保持原有权限，要这些权限的操作继续被拒'),
  ('repo.protected_change','提交改到准入、发布、runner 检查或 workflow 的环境、密钥、触发器，合并前要 Owner 放行',
    '所列提交可以通过准入并合并','所列提交停在准入，不能合并'),
  ('model.dataset_split.verify','核验第一方模型数据来源属于高风险权限，只能由 Owner 决定',
    '当前连接可在 1 小时内核验所列来源的记录','所列来源不被核验，相关模型数据工作等待'),
  ('model.dataset_split.recognize','认定第一方模型数据来源属于高风险权限，只能由 Owner 决定',
    '当前连接可在 1 小时内写入所列来源的认定记录','所列来源不被认定，相关模型数据工作等待'),
  ('model.dataset_split.producer','登记第一方模型数据来源生产者属于高风险权限，只能由 Owner 决定',
    '当前连接可在 1 小时内登记所列来源生产者','所列生产者不被登记，相关模型数据工作等待'),
  ('model.dataset_split.bootstrap','一次创建生产者、权限投影与认定记录属于高风险权限，只能由 Owner 决定',
    '一次创建所列生产者、权限投影与认定记录；不授权 Kernel、M2 或训练','什么都不创建，相关模型数据工作等待'),
  ('ci.resident_upgrade','原地升级会让该节点短暂停接 CI，只能由 Owner 决定','所列节点原地升级到指定的包',
    '节点保持现有版本；请求过期后要重新发起'),
  ('ci.connection_renew','续期等于延长本节点连接的访问权限，只能由 Owner 决定','本节点换上同权限的新连接，继续接 CI',
    '旧连接到期后本节点停止接 CI'),
  ('fleet.accept','新节点包要装到全部登记节点上，只能由 Owner 决定接受','全部登记节点原地升级，当班节点升级时 CI 暂停几分钟',
    '发布命令一直等待，节点停在上一代；请求 24 小时后过期可重开'),
  ('ci.hosted_identity','登记托管 CI 身份等于让 GitHub 托管作业以这条连接的身份调用准入与列车入口，只能由 Owner 决定',
    '本仓库 clued-admission 环境里 main 上的托管作业以这条连接的身份调用准入与列车入口，调用时顺延这条连接的到期日',
    '不登记，托管作业继续用现有令牌；请求过期后要重新发起')
) v(action,owner_why,if_approved,if_ignored) where a.action=v.action;
-- A CHECK, not SET NOT NULL (release-migration-compat): a new action without the three sentences is refused.
alter table clued_private.owner_grant_actions add constraint owner_grant_actions_notice_check
  check (owner_why is not null and if_approved is not null and if_ignored is not null
    and char_length(owner_why) between 1 and 200 and char_length(if_approved) between 1 and 200
    and char_length(if_ignored) between 1 and 200);

-- 2. 按请求的事实 -------------------------------------------------------------------------------

alter table clued_private.owner_requests_v1
  add column subject jsonb check (subject is null or jsonb_typeof(subject)='object');
create index owner_requests_v1_pending_idx on clued_private.owner_requests_v1(created_at,id) where status='pending';

-- 3. 五件事一个函数 -----------------------------------------------------------------------------

create function clued_private.owner_request_notice_v1(r clued_private.owner_requests_v1) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object(
    'what',case when r.action='fleet.accept' and p.parts is not null then
        case when clued_private.fleet_package_generation_v1(p.parts[2])>0
          then '第 '||clued_private.fleet_package_generation_v1(p.parts[2])::text||' 代通用节点包'
          else '通用节点包 '||p.parts[2] end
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

-- 4. 设备、送达、VAPID --------------------------------------------------------------------------

-- Only the push services' own hosts: the Worker posts to these and nowhere else.
create function clued_private.owner_notify_endpoint_ok_v1(p_endpoint text) returns boolean
language sql immutable set search_path='' as $$
  select p_endpoint is not null and p_endpoint ~
    '^https://(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9-]+\.notify\.windows\.com|web\.push\.apple\.com)/[!-~]+$'
$$;

create table clued_private.owner_notify_subscriptions_v1 (
  user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null check (clued_private.owner_notify_endpoint_ok_v1(endpoint)),
  p256dh text not null check (p256dh ~ '^B[A-Za-z0-9_-]{86}$'),
  auth text not null check (auth ~ '^[A-Za-z0-9_-]{22}$'),
  created_at timestamptz not null default clock_timestamp(),
  last_ok_at timestamptz,
  primary key (user_id,endpoint)
);
create table clued_private.owner_notify_deliveries_v1 (
  request_id uuid primary key references clued_private.owner_requests_v1(id) on delete cascade,
  first_sent_at timestamptz,
  devices integer not null default 0 check (devices>=0),
  last_error text,
  updated_at timestamptz not null default clock_timestamp()
);
create table clued_private.owner_notify_vapid_v1 (
  id boolean primary key default true check (id),
  public_key text not null check (public_key ~ '^B[A-Za-z0-9_-]{86}$'),
  private_key text not null check (private_key ~ '^[A-Za-z0-9_-]{43}$'),
  created_at timestamptz not null default clock_timestamp()
);
alter table clued_private.owner_notify_subscriptions_v1 enable row level security;
alter table clued_private.owner_notify_deliveries_v1 enable row level security;
alter table clued_private.owner_notify_vapid_v1 enable row level security;
revoke all on clued_private.owner_notify_subscriptions_v1,clued_private.owner_notify_deliveries_v1,
  clued_private.owner_notify_vapid_v1 from public,anon,authenticated,service_role,clued_worker_gateway;

-- 4b. 开出即唤醒（设计 PLAN-owner-confirm-notify-20261205-trigger.md 的推荐方案 (c)）---------------
-- pg_net 只用在这里：请求开出、事务提交时向 Worker 发一个空的 POST。装不上只告警，
-- */10 那一拍照旧兜底，开请求不受影响（同 pg_cron 缺席时的写法）。
do $$ begin
  begin
    create extension if not exists pg_net with schema extensions;
  exception when others then
    raise warning 'owner_notify_wake_absent';
  end;
end $$;

-- Worker 每一拍随 due 交进来，最后一次为准；地址只有 wrangler 一处来源。
create table clued_private.owner_notify_wake_url_v1 (
  id boolean primary key default true check (id),
  wake_url text not null check (wake_url ~ '^https://[a-z0-9.-]+/api/owner-notify/wake$'),
  updated_at timestamptz not null default clock_timestamp()
);
alter table clued_private.owner_notify_wake_url_v1 enable row level security;
revoke all on clued_private.owner_notify_wake_url_v1 from public,anon,authenticated,service_role,clued_worker_gateway;

-- 5. 接口 ---------------------------------------------------------------------------------------

-- The Owner's own signed-in session turns notices on for this device: PushSubscription.toJSON() as the browser gives it.
create function public.clued_owner_notify_subscribe_v1(p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_owner uuid:=clued_private.authorization_owner_v12(); v_keys jsonb;
begin
  perform clued_private.intake_payload_cap_v1(p_input);
  v_keys:=case when jsonb_typeof(p_input)='object' and jsonb_typeof(p_input->'keys')='object' then p_input->'keys' end;
  if v_keys is null
      or not coalesce((select array_agg(k order by k collate "C") from jsonb_object_keys(
          case when v_keys is not null then p_input else '{}'::jsonb end) k)
        in (array['endpoint','keys'],array['endpoint','expirationTime','keys']),false)
      or (select array_agg(k order by k collate "C") from jsonb_object_keys(coalesce(v_keys,'{}'::jsonb)) k)
        is distinct from array['auth','p256dh']
      or jsonb_typeof(p_input->'endpoint') is distinct from 'string'
      or not clued_private.owner_notify_endpoint_ok_v1(p_input->>'endpoint')
      or (p_input ? 'expirationTime' and jsonb_typeof(p_input->'expirationTime') not in ('number','null'))
      or jsonb_typeof(v_keys->'p256dh') is distinct from 'string' or v_keys->>'p256dh' !~ '^B[A-Za-z0-9_-]{86}$'
      or jsonb_typeof(v_keys->'auth') is distinct from 'string' or v_keys->>'auth' !~ '^[A-Za-z0-9_-]{22}$' then
    raise exception 'owner_notify_subscription_invalid' using errcode='22023'; end if;
  perform clued_private.owner_grant_lock_v1(v_owner);
  insert into clued_private.owner_notify_subscriptions_v1(user_id,endpoint,p256dh,auth)
    values(v_owner,p_input->>'endpoint',v_keys->>'p256dh',v_keys->>'auth')
    on conflict (user_id,endpoint) do update set p256dh=excluded.p256dh,auth=excluded.auth;
  return jsonb_build_object('status','committed','devices',
    (select count(*) from clued_private.owner_notify_subscriptions_v1 s where s.user_id=v_owner));
end $$;

create function public.clued_owner_notify_unsubscribe_v1(p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_owner uuid:=clued_private.authorization_owner_v12(); v_removed integer;
begin
  perform clued_private.intake_payload_cap_v1(p_input);
  if jsonb_typeof(p_input) is distinct from 'object'
      or exists(select 1 from jsonb_object_keys(case when jsonb_typeof(p_input)='object' then p_input else '{}'::jsonb end) k
        where k<>'endpoint')
      or jsonb_typeof(p_input->'endpoint') is distinct from 'string' then
    raise exception 'owner_notify_subscription_invalid' using errcode='22023'; end if;
  perform clued_private.owner_grant_lock_v1(v_owner);
  delete from clued_private.owner_notify_subscriptions_v1 s where s.user_id=v_owner and s.endpoint=p_input->>'endpoint';
  get diagnostics v_removed=row_count;
  return jsonb_build_object('status','committed','removed',v_removed,'devices',
    (select count(*) from clued_private.owner_notify_subscriptions_v1 s where s.user_id=v_owner));
end $$;

-- What the Owner's signed-in page needs to turn notices on for a device: the Worker's public VAPID key
-- (applicationServerKey; null until the Worker's first due call hands a pair in) and how many devices are on.
-- The private key never leaves owner_notify_vapid_v1 except to the Worker's gateway (clued_owner_notify_due_v1).
-- volatile: authorization_owner_v12 reads the account FOR SHARE, which a read-only (stable) call cannot.
create function public.clued_owner_notify_status_v1(p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_owner uuid:=clued_private.authorization_owner_v12();
begin
  perform clued_private.intake_payload_cap_v1(p_input);
  if p_input is distinct from '{}'::jsonb then
    raise exception 'owner_notify_input_invalid' using errcode='22023'; end if;
  return jsonb_build_object('status','ok',
    'public_key',(select v.public_key from clued_private.owner_notify_vapid_v1 v where v.id),
    'devices',(select count(*) from clued_private.owner_notify_subscriptions_v1 s where s.user_id=v_owner));
end $$;

-- The Worker's push sender, through the gateway as clued_worker_due_v1 checks it. The key pair: the first one the
-- Worker hands in stays. The requests: pending, not expired, the Owner has a device, never delivered.
create function public.clued_owner_notify_due_v1(p_token_hash text,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  bearer text := nullif(current_setting('request.headers',true),'')::jsonb->>'authorization';
  v_vapid clued_private.owner_notify_vapid_v1%rowtype;
begin
  if current_setting('role',true) is distinct from 'clued_worker_gateway'
     or bearer is null or bearer !~* '^Bearer [^[:space:]]+$'
     or p_token_hash is distinct from encode(sha256(convert_to(substr(bearer,8),'UTF8')),'hex') then
    raise exception 'worker_gateway_required' using errcode='42501';
  end if;
  perform clued_private.intake_payload_cap_v1(p_input);
  if jsonb_typeof(p_input) is distinct from 'object'
      or exists(select 1 from jsonb_object_keys(case when jsonb_typeof(p_input)='object' then p_input else '{}'::jsonb end) k
        where k not in ('vapid','wake_url'))
      or (jsonb_typeof(p_input)='object' and p_input ? 'wake_url' and (jsonb_typeof(p_input->'wake_url') is distinct from 'string'
        or p_input->>'wake_url' !~ '^https://[a-z0-9.-]+/api/owner-notify/wake$'))
      or (jsonb_typeof(p_input)='object' and p_input ? 'vapid' and (jsonb_typeof(p_input->'vapid') is distinct from 'object'
        or (select array_agg(k order by k collate "C") from jsonb_object_keys(
            case when jsonb_typeof(p_input->'vapid')='object' then p_input->'vapid' else '{}'::jsonb end) k)
          is distinct from array['private_key','public_key']
        or jsonb_typeof(p_input->'vapid'->'public_key') is distinct from 'string'
        or p_input->'vapid'->>'public_key' !~ '^B[A-Za-z0-9_-]{86}$'
        or jsonb_typeof(p_input->'vapid'->'private_key') is distinct from 'string'
        or p_input->'vapid'->>'private_key' !~ '^[A-Za-z0-9_-]{43}$')) then
    raise exception 'owner_notify_input_invalid' using errcode='22023'; end if;
  if p_input ? 'vapid' then
    insert into clued_private.owner_notify_vapid_v1(id,public_key,private_key)
      values(true,p_input->'vapid'->>'public_key',p_input->'vapid'->>'private_key')
      on conflict (id) do nothing;
  end if;
  -- The Worker's own address, as it last handed it in: the wake trigger below posts to it.
  if p_input ? 'wake_url' then
    insert into clued_private.owner_notify_wake_url_v1(id,wake_url) values(true,p_input->>'wake_url')
      on conflict (id) do update set wake_url=excluded.wake_url,updated_at=clock_timestamp();
  end if;
  select * into v_vapid from clued_private.owner_notify_vapid_v1 where id;
  return jsonb_build_object('status','ok',
    'vapid',case when v_vapid.id is null then null
      else jsonb_build_object('public_key',v_vapid.public_key,'private_key',v_vapid.private_key) end,
    'requests',coalesce((select jsonb_agg(jsonb_build_object('request_id',r.id,
        'notice',clued_private.owner_request_notice_v1(r),
        'devices',(select jsonb_agg(jsonb_build_object('endpoint',s.endpoint,'p256dh',s.p256dh,'auth',s.auth)
            order by s.created_at,s.endpoint)
          from clued_private.owner_notify_subscriptions_v1 s where s.user_id=r.user_id)) order by r.created_at,r.id)
      from clued_private.owner_requests_v1 r
      where r.status='pending' and r.expires_at>clock_timestamp()
        and exists(select 1 from clued_private.owner_notify_subscriptions_v1 s where s.user_id=r.user_id)
        and not exists(select 1 from clued_private.owner_notify_deliveries_v1 d
          where d.request_id=r.id and d.first_sent_at is not null)),'[]'::jsonb));
end $$;

-- What the push services answered, per request: ok (delivered), gone (404/410: the device is removed), the last error.
-- Every item is checked before any is applied: a report with one bad item changes nothing.
create function public.clued_owner_notify_report_v1(p_token_hash text,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  bearer text := nullif(current_setting('request.headers',true),'')::jsonb->>'authorization';
  v_item jsonb; v_user uuid; v_sent integer; v_recorded integer:=0; v_at timestamptz:=clock_timestamp();
begin
  if current_setting('role',true) is distinct from 'clued_worker_gateway'
     or bearer is null or bearer !~* '^Bearer [^[:space:]]+$'
     or p_token_hash is distinct from encode(sha256(convert_to(substr(bearer,8),'UTF8')),'hex') then
    raise exception 'worker_gateway_required' using errcode='42501';
  end if;
  perform clued_private.intake_payload_cap_v1(p_input);
  if jsonb_typeof(p_input) is distinct from 'object'
      or exists(select 1 from jsonb_object_keys(case when jsonb_typeof(p_input)='object' then p_input else '{}'::jsonb end) k
        where k<>'results')
      or jsonb_typeof(p_input->'results') is distinct from 'array' then
    raise exception 'owner_notify_input_invalid' using errcode='22023'; end if;
  for v_item in select e from jsonb_array_elements(p_input->'results') e loop
    if jsonb_typeof(v_item) is distinct from 'object' then
      raise exception 'owner_notify_input_invalid' using errcode='22023'; end if;
    if (select array_agg(k order by k collate "C") from jsonb_object_keys(v_item) k)
          is distinct from array['error','gone','ok','request_id']
        or jsonb_typeof(v_item->'request_id') is distinct from 'string'
        or v_item->>'request_id' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        or jsonb_typeof(v_item->'ok') is distinct from 'array' or jsonb_typeof(v_item->'gone') is distinct from 'array'
        or exists(select 1 from jsonb_array_elements(
            case when jsonb_typeof(v_item->'ok')='array' then v_item->'ok' else '[]'::jsonb end
            ||case when jsonb_typeof(v_item->'gone')='array' then v_item->'gone' else '[]'::jsonb end) x
          where jsonb_typeof(x) is distinct from 'string')
        or jsonb_typeof(v_item->'error') not in ('string','null') then
      raise exception 'owner_notify_input_invalid' using errcode='22023'; end if;
  end loop;
  for v_item in select e from jsonb_array_elements(p_input->'results') e loop
    select r.user_id into v_user from clued_private.owner_requests_v1 r where r.id=(v_item->>'request_id')::uuid;
    if not found then continue; end if;
    perform clued_private.owner_grant_lock_v1(v_user);
    delete from clued_private.owner_notify_subscriptions_v1 s
      where s.user_id=v_user and s.endpoint in (select jsonb_array_elements_text(v_item->'gone'));
    update clued_private.owner_notify_subscriptions_v1 s set last_ok_at=v_at
      where s.user_id=v_user and s.endpoint in (select jsonb_array_elements_text(v_item->'ok'));
    get diagnostics v_sent=row_count;
    insert into clued_private.owner_notify_deliveries_v1 as d(request_id,first_sent_at,devices,last_error,updated_at)
      values((v_item->>'request_id')::uuid,case when v_sent>0 then v_at end,v_sent,v_item->>'error',v_at)
      on conflict (request_id) do update set first_sent_at=coalesce(d.first_sent_at,excluded.first_sent_at),
        devices=greatest(d.devices,excluded.devices),last_error=excluded.last_error,updated_at=excluded.updated_at;
    v_recorded:=v_recorded+1;
  end loop;
  return jsonb_build_object('status','ok','recorded',v_recorded);
end $$;

-- 开出即唤醒：请求以待确认状态开出、事务提交时，Owner 有设备、Worker 交过唤醒地址、net.http_post 在，
-- 就向那个地址发一个空的 POST。整段包在异常里：通知出错只能不做，不能挡住开请求；
-- pg_net 的请求随事务提交，回滚就不发。同 wakeProjectionRefresh 的事件唤醒，但起点在库里，
-- 所以 Worker、直连 PostgREST、psql 三族开请求的路都盖到（设计 PLAN-owner-confirm-notify-20261205-trigger.md）。
create function clued_private.owner_notify_wake_v1() returns trigger
language plpgsql security definer set search_path='' as $$
declare v_url text; v_req clued_private.owner_requests_v1%rowtype;
begin
  begin
    -- 提交时重读本行：同一事务里被批掉（自动批准）或改掉的请求不再算待确认。
    select * into v_req from clued_private.owner_requests_v1 r where r.id=new.id;
    if not found or v_req.status is distinct from 'pending' then return null; end if;
    select w.wake_url into v_url from clued_private.owner_notify_wake_url_v1 w where w.id;
    if v_url is null then return null; end if;
    if not exists(select 1 from clued_private.owner_notify_subscriptions_v1 s where s.user_id=v_req.user_id) then
      return null; end if;
    if not exists(select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
        where n.nspname='net' and p.proname='http_post') then return null; end if;
    perform net.http_post(v_url,'{}'::jsonb);
  exception when others then null;
  end;
  return null;
end $$;

create constraint trigger owner_notify_wake_v1 after insert on clued_private.owner_requests_v1
  deferrable initially deferred for each row execute function clued_private.owner_notify_wake_v1();

-- The fleet acceptance request's notice, read as clued_fleet_accept_status_v1 reads the answer: anyone, no token.
-- The answer itself stays as it is (previous generations read it key for key).
create function public.clued_fleet_accept_notice_v1(p_resource text)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare v_identity clued_private.release_identity_v1%rowtype; v_parts text[]; v_answer jsonb;
  v_req clued_private.owner_requests_v1%rowtype;
begin
  v_parts:=clued_private.fleet_accept_parts_v1(p_resource);
  if v_parts is null then raise exception 'fleet_accept_resource_invalid' using errcode='22023'; end if;
  select * into v_identity from clued_private.release_identity_v1;
  if not found then raise exception 'release_door_identity_missing' using errcode='55000'; end if;
  if v_parts[1]<>v_identity.repository then
    raise exception 'fleet_accept_resource_invalid' using errcode='22023'; end if;
  v_answer:=clued_private.fleet_accept_answer_v1(v_identity.user_id,v_identity.anchor_binding_id,p_resource);
  if v_answer->>'status' is distinct from 'pending' then
    return jsonb_build_object('status',v_answer->>'status'); end if;
  select * into v_req from clued_private.owner_requests_v1 r where r.id=(v_answer->>'request_id')::uuid;
  return jsonb_build_object('status','pending','request_id',v_req.id,
    'owner_notice',clued_private.owner_request_notice_v1(v_req),
    'owner_notified_at',(select d.first_sent_at from clued_private.owner_notify_deliveries_v1 d where d.request_id=v_req.id));
end $$;

-- 6. 读回 ---------------------------------------------------------------------------------------

-- Same as 20261004200000 with the auto_approved key of 20261008170000, plus notice and notified_at.
create or replace function clued_private.owner_request_public_v1(r clued_private.owner_requests_v1) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('request_id',r.id,'action',r.action,'resources',to_jsonb(r.resources),
    'task_id',r.task_id,
    'status',case when r.status='pending' and r.expires_at<=clock_timestamp() then 'expired' else r.status end,
    'confirm_path','/confirm/'||r.id::text,'created_at',r.created_at,'expires_at',r.expires_at,
    'decided_at',r.decided_at,
    'notice',clued_private.owner_request_notice_v1(r),
    'notified_at',(select d.first_sent_at from clued_private.owner_notify_deliveries_v1 d where d.request_id=r.id),
    'grant',(select jsonb_build_object('grant_id',g.id,'expires_at',g.expires_at,'max_uses',g.max_uses,
        'uses',g.uses,'revoked',g.revoked_at is not null,'any_agent',g.grantee_binding_id is null,
        'auto_approved',g.auto_approve_id is not null)
      from clued_private.owner_grants_v1 g where g.id=r.grant_id),
    'bundle',case when r.bundle_id is null then null else
      (select jsonb_agg(jsonb_build_object('request_id',x.id,'action',x.action,'resources',to_jsonb(x.resources),
          'status',case when x.status='pending' and x.expires_at<=clock_timestamp() then 'expired' else x.status end,
          'confirm_path','/confirm/'||x.id::text) order by x.created_at,x.id)
        from clued_private.owner_requests_v1 x where x.user_id=r.user_id and x.bundle_id=r.bundle_id) end)
$$;

-- Same as 20261125100000 with the delivery edits of 20261127120000, plus the optional main commit.
create or replace function clued_private.fleet_accept_door_v1(p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_identity clued_private.release_identity_v1%rowtype; v_anchor public.clued_agent_bindings;
  v_resource text; v_parts text[]; v_answer jsonb; v_req clued_private.owner_requests_v1%rowtype;
begin
  perform clued_private.intake_payload_cap_v1(p_input);
  if jsonb_typeof(p_input) is distinct from 'object'
      or exists(select 1 from jsonb_object_keys(p_input) k where k not in ('action','resources','run_id','run_attempt','delivery','commit'))
      or p_input->>'action' is distinct from 'fleet.accept'
      or (p_input ? 'run_id' and (jsonb_typeof(p_input->'run_id') is distinct from 'string'
        or p_input->>'run_id' !~ '^[1-9][0-9]{0,19}$'))
      or (p_input ? 'run_attempt' and (jsonb_typeof(p_input->'run_attempt') is distinct from 'string'
        or p_input->>'run_attempt' !~ '^[1-9][0-9]{0,5}$'))
      or (p_input ? 'commit' and (jsonb_typeof(p_input->'commit') is distinct from 'string'
        or p_input->>'commit' !~ '^[0-9a-f]{40}$')) then
    raise exception 'fleet_accept_door_input_invalid' using errcode='22023'; end if;
  -- The identity, as clued_private.release_door_v1 checks it.
  select * into v_identity from clued_private.release_identity_v1;
  if not found then raise exception 'release_door_identity_missing' using errcode='55000'; end if;
  perform clued_private.authorization_account_v12(v_identity.user_id);
  select * into v_anchor from public.clued_agent_bindings b
    where b.id=v_identity.anchor_binding_id and b.user_id=v_identity.user_id;
  if not found or v_anchor.revoked_at is null then
    raise exception 'release_door_identity_invalid' using errcode='55000'; end if;
  if not exists(select 1 from clued_private.owner_grant_actions a
      where a.action='fleet.accept' and a.doors=array['fleet-accept'] and not a.auto_approvable) then
    raise exception 'fleet_accept_door_action_missing' using errcode='55000'; end if;
  if jsonb_typeof(p_input->'resources') is distinct from 'array' or jsonb_array_length(p_input->'resources')<>1
      or jsonb_typeof(p_input->'resources'->0) is distinct from 'string' then
    raise exception 'fleet_accept_door_resources_invalid' using errcode='22023'; end if;
  v_resource:=p_input->'resources'->>0;
  v_parts:=clued_private.fleet_accept_parts_v1(v_resource);
  if v_parts is null or v_parts[1]<>v_identity.repository then
    raise exception 'fleet_accept_door_resources_invalid' using errcode='22023'; end if;
  perform clued_private.owner_grant_lock_v1(v_identity.user_id);
  v_answer:=clued_private.fleet_accept_answer_v1(v_identity.user_id,v_anchor.id,v_resource);
  -- Accepted, or rejected by the Owner: both final. The Owner's no is never asked again for this
  -- package; accepting it takes a new version. Only none and expired open a request.
  if v_answer->>'status' in ('accepted','rejected') then return v_answer; end if;
  if v_answer ? 'conflict' then
    raise exception 'fleet_accept_version_already_accepted' using errcode='22023'; end if;
  -- Ask the Owner: the pending request for this resource, or a new one. Never
  -- consumed here, never approved here.
  if clued_private.fleet_package_generation_v1(v_parts[2])>=25 then
    if p_input->'delivery'->'candidate'->>'repository' is distinct from v_parts[1]
        or p_input->'delivery'->'candidate'->>'version' is distinct from v_parts[2]
        or p_input->'delivery'->'candidate'->>'archiveSha256' is distinct from v_parts[3]
        or p_input->'delivery'->'candidate'->>'requestSha256' is distinct from v_parts[4] then
      raise exception 'fleet_delivery_subject_invalid' using errcode='22023'; end if;
    perform clued_private.fleet_delivery_require_snapshot_v1(p_input->'delivery'->'candidate',p_input->'delivery'->>'snapshotToken');
  end if;
  v_req:=clued_private.owner_grant_door_request_v1(v_anchor,'fleet.accept',array[v_resource]);
  -- Where the package came from, for the Owner's notice: written once on the request this call opened or
  -- found; a request that already has one keeps it.
  if p_input ? 'commit' then
    update clued_private.owner_requests_v1 set subject=jsonb_build_object('commit',p_input->>'commit')
      where id=v_req.id and subject is null;
  end if;
  return clued_private.fleet_accept_answer_v1(v_identity.user_id,v_anchor.id,v_resource);
end $$;

-- 权限 ------------------------------------------------------------------------------------------

revoke all on function clued_private.owner_request_notice_v1(clued_private.owner_requests_v1),
  clued_private.owner_notify_endpoint_ok_v1(text),clued_private.owner_notify_wake_v1()
  from public,anon,authenticated,service_role,clued_worker_gateway;
revoke all on function public.clued_owner_notify_subscribe_v1(jsonb),public.clued_owner_notify_unsubscribe_v1(jsonb),
  public.clued_owner_notify_status_v1(jsonb),
  public.clued_owner_notify_due_v1(text,jsonb),public.clued_owner_notify_report_v1(text,jsonb),
  public.clued_fleet_accept_notice_v1(text)
  from public,anon,authenticated,service_role,clued_worker_gateway;
grant execute on function public.clued_owner_notify_subscribe_v1(jsonb),public.clued_owner_notify_unsubscribe_v1(jsonb),
  public.clued_owner_notify_status_v1(jsonb)
  to authenticated;
grant execute on function public.clued_owner_notify_due_v1(text,jsonb),public.clued_owner_notify_report_v1(text,jsonb)
  to clued_worker_gateway;
grant execute on function public.clued_fleet_accept_notice_v1(text) to anon;

notify pgrst,'reload schema';
