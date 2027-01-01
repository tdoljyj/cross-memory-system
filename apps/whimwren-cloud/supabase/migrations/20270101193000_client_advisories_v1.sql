-- Client advisories, batch 1 (Tasks 85bd3d6d MCP missing tools + 210ac820
-- Skill update; proposal v2, Note bf25aeb7). The Worker computes advisory
-- candidates on resume (worker/client-advisories.ts); this migration owns the
-- durable state: one row per installation (Binding + installation_id, §1.1)
-- and one per advisory key (installation + kind + classification + target,
-- §1.7), so acknowledgement snooze (7 days, Owner-approved), Owner
-- suppression/false-positive marks and first/last seen survive across
-- sessions and devices. Batch 1 only returns the signal on resume and shows
-- it on the Owner page; the contract relay/ack duty is batch 2, client-side
-- report injection is batch 3. Inbox/storage absence is not advised here
-- (§2.2): the contract's old text rules cover that cause until batch 2.
--
-- Privacy (§1.8): rows hold classification, missing set, versions and times
-- only — no paths, no device fingerprint. Retention is 90 days (opportunistic
-- cleanup on sync, registered in retention-classes.json); revoking a Binding
-- deletes its rows at once (trigger below).
set local lock_timeout='5s';
set constraints all immediate;

create table whimwren_private.client_installations_v1 (
  binding_id uuid not null references public.whimwren_agent_bindings(id) on delete cascade,
  installation_id text not null check (installation_id ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  user_id uuid not null,
  host_kind text not null default 'other' check (host_kind in ('claude-code','codex','muse','other')),
  source text not null default 'agent_asserted' check (source in ('observed','agent_asserted')),
  skill_summary jsonb not null default '[]'::jsonb,
  manifest_hash text check (manifest_hash is null or manifest_hash ~ '^[0-9a-f]{64}$'),
  first_seen_at timestamptz not null default clock_timestamp(),
  last_seen_at timestamptz not null default clock_timestamp(),
  last_report_at timestamptz,
  primary key (binding_id,installation_id)
);

create table whimwren_private.client_advisories_v1 (
  id uuid primary key default gen_random_uuid(),
  binding_id uuid not null references public.whimwren_agent_bindings(id) on delete cascade,
  installation_id text not null,
  user_id uuid not null,
  advisory_key text not null check (char_length(advisory_key) between 1 and 160),
  kind text not null check (kind in
    ('skill_update','mcp_tools_missing','mcp_tools_removed','mcp_schema_stale','client_report_unknown')),
  classification text not null check (char_length(classification) between 1 and 64),
  severity text not null check (severity in ('low','normal','high')),
  action text not null check (char_length(action) between 1 and 64),
  owner_message text not null check (char_length(owner_message) between 1 and 1000),
  details jsonb not null default '{}'::jsonb,
  target text not null default '' check (char_length(target)<=512),
  source text not null default 'agent_asserted' check (source in ('observed','agent_asserted')),
  state text not null default 'active' check (state in ('active','resolved')),
  owner_state text not null default 'none'
    check (owner_state in ('none','acknowledged','suppressed','false_positive')),
  first_seen_at timestamptz not null default clock_timestamp(),
  last_seen_at timestamptz not null default clock_timestamp(),
  resolved_at timestamptz,
  agent_acked_at timestamptz,
  agent_snooze_until timestamptz,
  owner_snooze_until timestamptz,
  high_notified_at timestamptz,
  unique (binding_id,installation_id,advisory_key)
);
create index client_advisories_v1_user_idx
  on whimwren_private.client_advisories_v1(user_id,state,severity,last_seen_at desc);

-- First time this deployment served a skill.whimwren version: the 48h channel
-- grace (§3) runs from here, so a version bump needs no release-process row.
create table whimwren_private.client_component_releases_v1 (
  component text not null check (char_length(component) between 1 and 64),
  version text not null check (version ~ '^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$'),
  first_seen_at timestamptz not null default clock_timestamp(),
  primary key (component,version)
);

alter table whimwren_private.client_installations_v1 enable row level security;
alter table whimwren_private.client_advisories_v1 enable row level security;
alter table whimwren_private.client_component_releases_v1 enable row level security;
revoke all on whimwren_private.client_installations_v1,
  whimwren_private.client_advisories_v1,
  whimwren_private.client_component_releases_v1
  from public,anon,authenticated,service_role,clued_worker_gateway;
do $acl$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='whimwren_worker_gateway') then
    revoke all on whimwren_private.client_installations_v1,
      whimwren_private.client_advisories_v1,
      whimwren_private.client_component_releases_v1 from whimwren_worker_gateway;
  end if;
end $acl$;

-- Binding revoked => its advisory state goes with it (§1.8), not at retention.
create function whimwren_private.client_advisories_binding_revoked_v1() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.revoked_at is not null and old.revoked_at is null then
    delete from whimwren_private.client_advisories_v1 where binding_id=new.id;
    delete from whimwren_private.client_installations_v1 where binding_id=new.id;
  end if;
  return new;
end $$;
create trigger whimwren_client_advisories_binding_revoked_v1
  after update of revoked_at on public.whimwren_agent_bindings
  for each row execute function whimwren_private.client_advisories_binding_revoked_v1();

-- One advisory as resume and the Owner page read it. notify stays true until
-- acknowledged (§1.3): it is never consumed by being returned.
create function whimwren_private.client_advisory_view_v1(a whimwren_private.client_advisories_v1)
returns jsonb language sql stable set search_path='' as $$
  select jsonb_build_object(
    'id',a.advisory_key,'row_id',a.id,'installation_id',a.installation_id,
    'kind',a.kind,'classification',a.classification,'severity',a.severity,
    'action',a.action,'owner_message',a.owner_message,'details',a.details,
    'source',a.source,'state',a.state,'owner_state',a.owner_state,
    'first_seen_at',a.first_seen_at,'last_seen_at',a.last_seen_at,
    'notify',a.state='active'
      and a.owner_state not in ('suppressed','false_positive')
      and (a.agent_snooze_until is null or a.agent_snooze_until<=clock_timestamp())
      and (a.owner_snooze_until is null or a.owner_snooze_until<=clock_timestamp()))
$$;

create function whimwren_private.client_advisories_active_v1(p_binding uuid,p_installation text)
returns jsonb language sql stable set search_path='' as $$
  select coalesce(jsonb_agg(whimwren_private.client_advisory_view_v1(a)
      order by case a.severity when 'high' then 0 when 'normal' then 1 else 2 end,
        a.first_seen_at,a.advisory_key),'[]'::jsonb)
  from whimwren_private.client_advisories_v1 a
  where a.binding_id=p_binding and a.state='active'
    and a.installation_id in (p_installation,'unknown')
$$;

-- The Worker's door. action=context reads what classification needs (the
-- Binding's scopes, the skill grace clock) before candidates are computed;
-- action=sync persists candidates/ack and returns the active list. Both are
-- idempotent: the same report replayed changes nothing but last_seen (§1.3).
create function public.whimwren_client_advisories_sync_v1(p_token_hash text,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  b public.whimwren_agent_bindings%rowtype;
  v_scope text; v_action text:=p_input->>'action';
  v_installation text:=coalesce(nullif(p_input->>'installation_id',''),'unknown');
  v_now timestamptz:=clock_timestamp();
  v_item jsonb; v_keys text[]:='{}'; v_covered text[]:='{}'; v_released timestamptz;
begin
  perform whimwren_private.intake_payload_cap_v1(p_input);
  if jsonb_typeof(p_input) is distinct from 'object'
      or v_action not in ('context','sync')
      or v_installation !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' then
    raise exception 'client_advisories_input_invalid' using errcode='22023'; end if;
  -- A connection for one project has no 'global'; resolve_binding decides
  -- (the response-reminders pattern).
  select case when 'global'=any(r.scopes) or '*'=any(r.scopes) then 'global' else r.scopes[1] end
    into v_scope
    from public.whimwren_agent_bindings x
    cross join lateral (select whimwren_private.binding_read_scopes_v2(x.user_id,x.id) scopes) r
    where x.token_hash=any(whimwren_private.credential_verifiers_v2(p_token_hash));
  b:=whimwren_private.resolve_binding(p_token_hash,'context:read',coalesce(v_scope,'global'));

  if coalesce(p_input->>'latest_skill_version','') ~ '^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$' then
    insert into whimwren_private.client_component_releases_v1(component,version)
      values('skill.whimwren',p_input->>'latest_skill_version')
      on conflict (component,version) do nothing;
    select first_seen_at into v_released from whimwren_private.client_component_releases_v1
      where component='skill.whimwren' and version=p_input->>'latest_skill_version';
  end if;

  if v_action='context' then
    return jsonb_build_object('status','ok','scopes',to_jsonb(b.scopes),
      'skill_released_at',v_released,
      'advisories',whimwren_private.client_advisories_active_v1(b.id,v_installation));
  end if;

  if jsonb_typeof(p_input->'candidates') is distinct from 'array'
      or jsonb_array_length(p_input->'candidates')>32
      or jsonb_typeof(coalesce(p_input->'ack','[]'::jsonb)) is distinct from 'array'
      or jsonb_array_length(coalesce(p_input->'ack','[]'::jsonb))>32
      or jsonb_typeof(coalesce(p_input->'covered_kinds','[]'::jsonb)) is distinct from 'array' then
    raise exception 'client_advisories_input_invalid' using errcode='22023'; end if;
  select coalesce(array_agg(e),'{}') into v_covered
    from jsonb_array_elements_text(coalesce(p_input->'covered_kinds','[]'::jsonb)) e
    where e in ('skill_update','mcp_tools_missing','mcp_tools_removed','mcp_schema_stale','client_report_unknown');

  insert into whimwren_private.client_installations_v1
      (binding_id,installation_id,user_id,host_kind,source,skill_summary,manifest_hash,last_report_at)
    values(b.id,v_installation,b.user_id,
      case when p_input->>'host_kind' in ('claude-code','codex','muse') then p_input->>'host_kind' else 'other' end,
      case when p_input->>'source'='observed' then 'observed' else 'agent_asserted' end,
      case when jsonb_typeof(p_input->'skill_summary')='array' then p_input->'skill_summary' else '[]'::jsonb end,
      case when coalesce(p_input->>'manifest_hash','') ~ '^[0-9a-f]{64}$' then p_input->>'manifest_hash' end,
      case when p_input->'report_present'='true'::jsonb then v_now end)
    on conflict (binding_id,installation_id) do update set
      user_id=excluded.user_id,last_seen_at=v_now,
      host_kind=case when p_input->'report_present'='true'::jsonb then excluded.host_kind
                     else whimwren_private.client_installations_v1.host_kind end,
      source=case when p_input->'report_present'='true'::jsonb then excluded.source
                  else whimwren_private.client_installations_v1.source end,
      skill_summary=case when p_input->'report_present'='true'::jsonb then excluded.skill_summary
                         else whimwren_private.client_installations_v1.skill_summary end,
      manifest_hash=coalesce(excluded.manifest_hash,
        whimwren_private.client_installations_v1.manifest_hash),
      last_report_at=case when p_input->'report_present'='true'::jsonb then v_now
                          else whimwren_private.client_installations_v1.last_report_at end;

  -- Agent ack: relayed to the Owner, so the agent channel rests 7 days. The
  -- Owner page state is separate; an ack never marks the problem solved.
  update whimwren_private.client_advisories_v1 a
     set agent_acked_at=v_now,agent_snooze_until=v_now+interval '7 days'
   where a.binding_id=b.id and a.installation_id in (v_installation,'unknown')
     and a.state='active'
     and a.advisory_key in (select e from jsonb_array_elements_text(
       coalesce(p_input->'ack','[]'::jsonb)) e where char_length(e)<=160);

  for v_item in select e from jsonb_array_elements(p_input->'candidates') e loop
    if jsonb_typeof(v_item) is distinct from 'object'
        or coalesce(v_item->>'key','')='' or char_length(v_item->>'key')>160
        or coalesce(v_item->>'kind','') not in
          ('skill_update','mcp_tools_missing','mcp_tools_removed','mcp_schema_stale','client_report_unknown')
        or coalesce(v_item->>'severity','') not in ('low','normal','high')
        or char_length(coalesce(v_item->>'classification','')) not between 1 and 64
        or char_length(coalesce(v_item->>'action','')) not between 1 and 64
        or char_length(coalesce(v_item->>'owner_message','')) not between 1 and 1000
        or char_length(coalesce(v_item->>'target',''))>512
        or pg_catalog.pg_column_size(coalesce(v_item->'details','{}'::jsonb))>8192 then
      raise exception 'client_advisories_input_invalid' using errcode='22023'; end if;
    v_keys:=v_keys||(v_item->>'key');
    insert into whimwren_private.client_advisories_v1
        (binding_id,installation_id,user_id,advisory_key,kind,classification,severity,
         action,owner_message,details,target,source)
      values(b.id,v_installation,b.user_id,v_item->>'key',v_item->>'kind',
        v_item->>'classification',v_item->>'severity',v_item->>'action',
        v_item->>'owner_message',coalesce(v_item->'details','{}'::jsonb),
        coalesce(v_item->>'target',''),
        case when p_input->>'source'='observed' then 'observed' else 'agent_asserted' end)
      on conflict (binding_id,installation_id,advisory_key) do update set
        user_id=excluded.user_id,severity=excluded.severity,action=excluded.action,
        owner_message=excluded.owner_message,details=excluded.details,target=excluded.target,
        source=excluded.source,last_seen_at=v_now,
        -- A resolved advisory that recurs is a new occurrence: its clocks and
        -- the high push start over. Owner suppression/false-positive stands.
        first_seen_at=case when whimwren_private.client_advisories_v1.state='resolved'
                           then v_now else whimwren_private.client_advisories_v1.first_seen_at end,
        agent_acked_at=case when whimwren_private.client_advisories_v1.state='resolved'
                            then null else whimwren_private.client_advisories_v1.agent_acked_at end,
        agent_snooze_until=case when whimwren_private.client_advisories_v1.state='resolved'
                                then null else whimwren_private.client_advisories_v1.agent_snooze_until end,
        high_notified_at=case when whimwren_private.client_advisories_v1.state='resolved'
                              then null else whimwren_private.client_advisories_v1.high_notified_at end,
        state='active',resolved_at=null;
  end loop;

  -- Resolution only on observed evidence for covered kinds (§1.4): an
  -- agent_asserted "all current" never clears a standing advisory.
  if array_length(v_covered,1) is not null then
    update whimwren_private.client_advisories_v1 a
       set state='resolved',resolved_at=v_now
     where a.binding_id=b.id and a.installation_id=v_installation and a.state='active'
       and a.kind=any(v_covered) and not (a.advisory_key=any(v_keys));
  end if;

  if p_input->'report_present'='true'::jsonb then
    -- Reporting again ends the "stopped reporting" unknown for this Binding.
    update whimwren_private.client_advisories_v1 a
       set state='resolved',resolved_at=v_now
     where a.binding_id=b.id and a.installation_id='unknown' and a.state='active'
       and a.kind='client_report_unknown' and a.classification='stopped';
  elsif exists(select 1 from whimwren_private.client_installations_v1 i
               where i.binding_id=b.id and i.installation_id<>'unknown'
                 and i.last_report_at is not null
                 and i.last_report_at<v_now-interval '7 days'
                 and i.last_report_at>=v_now-interval '30 days') then
    -- Narrowed unknown (§1.7): only a Binding that used to report and has
    -- been silent for a week. A never-reporting pure-MCP host is not nagged.
    insert into whimwren_private.client_installations_v1(binding_id,installation_id,user_id)
      values(b.id,'unknown',b.user_id)
      on conflict (binding_id,installation_id) do update set last_seen_at=v_now;
    insert into whimwren_private.client_advisories_v1
        (binding_id,installation_id,user_id,advisory_key,kind,classification,severity,
         action,owner_message,details,target,source)
      values(b.id,'unknown',b.user_id,'client_report_unknown:stopped:binding',
        'client_report_unknown','stopped','low','verify_client_report',
        '这条连接以前会上报客户端状态，已经一周多没有上报了，Whimwren 无法判断它的工具表和 Skill 是否最新。 / This connection used to report its client state and has been silent for over a week, so its tool and Skill freshness is unknown.',
        '{"reason":"report_stopped"}'::jsonb,'stopped','observed')
      on conflict (binding_id,installation_id,advisory_key) do update set
        last_seen_at=v_now,state='active',resolved_at=null;
  end if;

  -- 90-day retention (§1.8), bounded to this Binding on each sync.
  delete from whimwren_private.client_advisories_v1
   where binding_id=b.id and last_seen_at<v_now-interval '90 days';
  delete from whimwren_private.client_installations_v1
   where binding_id=b.id and last_seen_at<v_now-interval '90 days';

  return jsonb_build_object('status','ok','scopes',to_jsonb(b.scopes),
    'skill_released_at',v_released,
    'advisories',whimwren_private.client_advisories_active_v1(b.id,v_installation));
end $$;

-- The Owner page door: list installations with their advisories, and the
-- Owner's own confirm/snooze/suppress/false-positive/clear (§1.3/§1.7).
-- The false-positive mark is also the batch-1 misreport metric (§4).
create function public.whimwren_client_advisories_owner_v1(p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_owner uuid:=whimwren_private.authorization_owner_v12();
  v_action text:=coalesce(p_input->>'action','list');
  v_now timestamptz:=clock_timestamp(); v_row uuid; v_changed integer;
begin
  perform whimwren_private.intake_payload_cap_v1(p_input);
  if jsonb_typeof(p_input) is distinct from 'object'
      or v_action not in ('list','confirm','snooze','suppress','false_positive','clear') then
    raise exception 'client_advisories_input_invalid' using errcode='22023'; end if;
  if v_action<>'list' then
    if coalesce(p_input->>'row_id','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
      raise exception 'client_advisories_input_invalid' using errcode='22023'; end if;
    v_row:=(p_input->>'row_id')::uuid;
    update whimwren_private.client_advisories_v1 a set
      owner_state=case v_action when 'confirm' then 'acknowledged'
        when 'snooze' then 'acknowledged' when 'suppress' then 'suppressed'
        when 'false_positive' then 'false_positive' else 'none' end,
      owner_snooze_until=case when v_action in ('confirm','snooze')
        then v_now+interval '7 days' else null end
     where a.id=v_row and a.user_id=v_owner;
    get diagnostics v_changed=row_count;
    if v_changed=0 then
      return jsonb_build_object('status','rejected','error_code','advisory_not_found'); end if;
  end if;
  return jsonb_build_object('status','ok','installations',coalesce((
    select jsonb_agg(jsonb_build_object(
        'binding_id',i.binding_id,'installation_id',i.installation_id,
        'host_kind',i.host_kind,'source',i.source,'skill_summary',i.skill_summary,
        'vendor',bd.vendor,'agent_name',bd.agent_name,
        'first_seen_at',i.first_seen_at,'last_seen_at',i.last_seen_at,
        'last_report_at',i.last_report_at,
        'expired',i.last_seen_at<v_now-interval '30 days',
        'advisories',coalesce((select jsonb_agg(
            whimwren_private.client_advisory_view_v1(a)
            order by case a.severity when 'high' then 0 when 'normal' then 1 else 2 end,
              a.first_seen_at)
          from whimwren_private.client_advisories_v1 a
          where a.binding_id=i.binding_id and a.installation_id=i.installation_id
            and a.state='active'),'[]'::jsonb))
      order by i.last_seen_at desc)
    from whimwren_private.client_installations_v1 i
    join public.whimwren_agent_bindings bd on bd.id=i.binding_id and bd.revoked_at is null
    where i.user_id=v_owner),'[]'::jsonb));
end $$;

-- High severity reaches the Owner's devices once per occurrence (§1.6/§1.8),
-- through the same web-push subscriptions/VAPID pair as owner requests.
-- Gateway-only, checked like whimwren_owner_notify_due_v1.
create function public.whimwren_client_advisory_notify_due_v1(p_token_hash text,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_bearer text:=nullif(current_setting('request.headers',true),'')::jsonb->>'authorization';
  v_vapid whimwren_private.owner_notify_vapid_v1%rowtype;
begin
  if current_setting('role',true) is distinct from 'whimwren_worker_gateway'
      or v_bearer is null or v_bearer !~* '^Bearer [^[:space:]]+$'
      or p_token_hash is distinct from encode(sha256(convert_to(substr(v_bearer,8),'UTF8')),'hex') then
    raise exception 'worker_gateway_required' using errcode='42501'; end if;
  perform whimwren_private.intake_payload_cap_v1(p_input);
  if jsonb_typeof(p_input) is distinct from 'object'
      or exists(select 1 from jsonb_object_keys(p_input) k where k<>'vapid')
      or (p_input ? 'vapid' and (jsonb_typeof(p_input->'vapid') is distinct from 'object'
        or coalesce(p_input->'vapid'->>'public_key','') !~ '^B[A-Za-z0-9_-]{86}$'
        or coalesce(p_input->'vapid'->>'private_key','') !~ '^[A-Za-z0-9_-]{43}$')) then
    raise exception 'client_advisories_input_invalid' using errcode='22023'; end if;
  if p_input ? 'vapid' then
    insert into whimwren_private.owner_notify_vapid_v1(id,public_key,private_key)
      values(true,p_input->'vapid'->>'public_key',p_input->'vapid'->>'private_key')
      on conflict (id) do nothing;
  end if;
  select * into v_vapid from whimwren_private.owner_notify_vapid_v1 where id;
  return jsonb_build_object('status','ok',
    'vapid',case when v_vapid.id is null then null
      else jsonb_build_object('public_key',v_vapid.public_key,'private_key',v_vapid.private_key) end,
    'requests',coalesce((select jsonb_agg(jsonb_build_object(
        'request_id',a.id,
        'notice',jsonb_build_object('kind','client_advisory',
          'title','Whimwren 客户端提醒','body',a.owner_message,'url','/client-advisories'),
        'devices',(select jsonb_agg(jsonb_build_object(
            'endpoint',s.endpoint,'p256dh',s.p256dh,'auth',s.auth)
            order by s.created_at,s.endpoint)
          from whimwren_private.owner_notify_subscriptions_v1 s where s.user_id=a.user_id))
        order by a.first_seen_at,a.id)
      from whimwren_private.client_advisories_v1 a
      where a.state='active' and a.severity='high' and a.high_notified_at is null
        and a.owner_state not in ('suppressed','false_positive')
        and (a.agent_snooze_until is null or a.agent_snooze_until<=clock_timestamp())
        and (a.owner_snooze_until is null or a.owner_snooze_until<=clock_timestamp())
        and exists(select 1 from whimwren_private.owner_notify_subscriptions_v1 s
                   where s.user_id=a.user_id)
      limit 50),'[]'::jsonb));
end $$;

create function public.whimwren_client_advisory_notify_report_v1(p_token_hash text,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_bearer text:=nullif(current_setting('request.headers',true),'')::jsonb->>'authorization';
  v_item jsonb; v_user uuid; v_recorded integer:=0; v_now timestamptz:=clock_timestamp();
begin
  if current_setting('role',true) is distinct from 'whimwren_worker_gateway'
      or v_bearer is null or v_bearer !~* '^Bearer [^[:space:]]+$'
      or p_token_hash is distinct from encode(sha256(convert_to(substr(v_bearer,8),'UTF8')),'hex') then
    raise exception 'worker_gateway_required' using errcode='42501'; end if;
  perform whimwren_private.intake_payload_cap_v1(p_input);
  if jsonb_typeof(p_input) is distinct from 'object'
      or jsonb_typeof(p_input->'results') is distinct from 'array'
      or jsonb_array_length(p_input->'results')>50 then
    raise exception 'client_advisories_input_invalid' using errcode='22023'; end if;
  for v_item in select e from jsonb_array_elements(p_input->'results') e loop
    if jsonb_typeof(v_item) is distinct from 'object'
        or coalesce(v_item->>'request_id','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        or jsonb_typeof(coalesce(v_item->'ok','[]'::jsonb)) is distinct from 'array'
        or jsonb_typeof(coalesce(v_item->'gone','[]'::jsonb)) is distinct from 'array' then
      raise exception 'client_advisories_input_invalid' using errcode='22023'; end if;
    select user_id into v_user from whimwren_private.client_advisories_v1
      where id=(v_item->>'request_id')::uuid;
    if v_user is null then continue; end if;
    if jsonb_array_length(coalesce(v_item->'ok','[]'::jsonb))>0 then
      update whimwren_private.client_advisories_v1
         set high_notified_at=v_now where id=(v_item->>'request_id')::uuid;
      v_recorded:=v_recorded+1;
    end if;
    delete from whimwren_private.owner_notify_subscriptions_v1 s
     where s.user_id=v_user
       and s.endpoint in (select e from jsonb_array_elements_text(
         coalesce(v_item->'gone','[]'::jsonb)) e);
  end loop;
  return jsonb_build_object('status','ok','recorded',v_recorded);
end $$;

revoke all on function public.whimwren_client_advisories_sync_v1(text,jsonb),
  public.whimwren_client_advisory_notify_due_v1(text,jsonb),
  public.whimwren_client_advisory_notify_report_v1(text,jsonb)
  from public,anon,authenticated,service_role;
grant execute on function public.whimwren_client_advisories_sync_v1(text,jsonb),
  public.whimwren_client_advisory_notify_due_v1(text,jsonb),
  public.whimwren_client_advisory_notify_report_v1(text,jsonb)
  to clued_worker_gateway;
do $grant$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='whimwren_worker_gateway') then
    grant execute on function public.whimwren_client_advisories_sync_v1(text,jsonb),
      public.whimwren_client_advisory_notify_due_v1(text,jsonb),
      public.whimwren_client_advisory_notify_report_v1(text,jsonb)
      to whimwren_worker_gateway;
  end if;
end $grant$;
revoke all on function public.whimwren_client_advisories_owner_v1(jsonb)
  from public,anon,authenticated,service_role,clued_worker_gateway;
do $grant$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='whimwren_worker_gateway') then
    revoke all on function public.whimwren_client_advisories_owner_v1(jsonb)
      from whimwren_worker_gateway;
  end if;
end $grant$;
grant execute on function public.whimwren_client_advisories_owner_v1(jsonb) to authenticated;

do $patch$
declare v_def text; v_anchor text:=$a$    else raise exception 'unknown_oauth_tool' using errcode='22023';$a$; v_count integer;
begin
  v_def:=replace(pg_catalog.pg_get_functiondef('public.whimwren_oauth_call(text,jsonb)'::regprocedure),E'\r\n',E'\n');
  v_count:=(length(v_def)-length(replace(v_def,v_anchor,'')))/length(v_anchor);
  if v_count<>1 then raise exception 'client_advisories_patch_anchor (%)',v_count; end if;
  execute replace(v_def,v_anchor,$r$    when 'whimwren_client_advisories' then return public.whimwren_client_advisories_sync_v1(v_binding.token_hash,v_input);
$r$||v_anchor);
end $patch$;
notify pgrst,'reload schema';
