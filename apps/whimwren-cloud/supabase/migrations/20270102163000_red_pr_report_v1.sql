-- Red PR report and reminders (task 8b5b3ef4, plan v1.2 §7/§9). The CI train
-- tick reports every open PR it sees: a red head is recorded with the Task and
-- the claim that owns it, a green head clears the row. The holder's session is
-- reminded beside its tool answers; a "fix" red that stays red for 30 minutes
-- pushes the Owner once per episode through the existing web-push pair (the
-- same subscriptions/VAPID row owner requests and client advisories use).
-- kind: "fix" (the code must change) vs "formality" (only Whimwren-side acts
-- are missing: head authorization, an independent review receipt, no live
-- claim). The classification's source of truth is AUTHORIZATION_ONLY_REASONS
-- in scripts/ci/whimwren-work-admission.mjs; the scanner sends kind, this
-- file stores it and never re-derives it.

set local lock_timeout='5s';

create table whimwren_private.red_pr_states_v1 (
  user_id uuid not null references auth.users(id) on delete cascade,
  repo_id text not null check (repo_id ~ '^[a-z0-9_.-]{1,100}/[a-z0-9_.-]{1,100}$'),
  pr_number bigint not null check (pr_number between 1 and 9999999999),
  head_sha text not null check (head_sha ~ '^[0-9a-f]{40}$'),
  kind text not null check (kind in ('fix','formality')),
  -- Per-element string validation lives in the report RPC (Postgres forbids
  -- subqueries in CHECK constraints); the table keeps the shape checks only.
  reasons jsonb not null check (jsonb_typeof(reasons)='array' and jsonb_array_length(reasons)<=20),
  task_id uuid not null,
  claim_id uuid not null,
  first_red_lease_version bigint not null check (first_red_lease_version>0),
  holder_binding_id uuid not null references public.whimwren_agent_bindings(id) on delete cascade,
  holder_session_ref text check (holder_session_ref is null or char_length(holder_session_ref) between 1 and 200),
  context_key text not null check (char_length(context_key) between 1 and 160),
  draft boolean not null default false,
  first_red_at timestamptz not null,
  last_red_at timestamptz not null,
  owner_notify_deferred boolean not null default false,
  owner_notified_at timestamptz,
  primary key (user_id, repo_id, pr_number),
  constraint red_pr_states_v1_red_order check (first_red_at<=last_red_at)
);
create index red_pr_states_v1_holder on whimwren_private.red_pr_states_v1(user_id,holder_binding_id,first_red_at);
create index red_pr_states_v1_due on whimwren_private.red_pr_states_v1(first_red_at)
  where kind='fix' and owner_notified_at is null;
alter table whimwren_private.red_pr_states_v1 enable row level security;
revoke all on whimwren_private.red_pr_states_v1 from public,anon,authenticated,service_role,whimwren_worker_gateway;

-- The Owner's switch for the 30-minute fix-red push. No row means on.
create table whimwren_private.red_pr_owner_notify_settings_v1 (
  user_id uuid primary key references auth.users(id) on delete cascade,
  enabled boolean not null default true,
  updated_at timestamptz not null default clock_timestamp()
);
alter table whimwren_private.red_pr_owner_notify_settings_v1 enable row level security;
revoke all on whimwren_private.red_pr_owner_notify_settings_v1 from public,anon,authenticated,service_role,whimwren_worker_gateway;

-- One inbox message per (claim, head, kind, reasons), sender-independent under
-- the per-user message lock, as the release reminders do. Never fails the
-- report: the caller wraps it and turns a failure into a warning.
create or replace function whimwren_private.red_pr_notice_v1(
  b public.whimwren_agent_bindings,s whimwren_private.red_pr_states_v1)
returns boolean language plpgsql volatile security definer set search_path='' as $$
declare v_message uuid:=extensions.gen_random_uuid(); v_receipt uuid; v_body text;
  v_idem text:='red-pr:'||s.claim_id::text||':'||s.head_sha||':'||md5(s.kind||coalesce(s.reasons::text,''));
  v_now timestamptz:=clock_timestamp();
  v_refs text[]:=array['claim:'||s.claim_id::text,'task:'||s.task_id::text,'pr:'||s.repo_id||'#'||s.pr_number::text];
  v_subject text:=case when s.kind='fix' then '红 PR：要修' else '红 PR：差手续' end;
begin
  perform whimwren_private.agent_message_lock(s.user_id);
  if not whimwren_private.agent_messages_enabled_v1(s.user_id) then return false; end if;
  if exists(select 1 from whimwren_private.agent_messages_v1 m
      where m.user_id=s.user_id and m.idempotency_key=v_idem) then return false; end if;
  v_body:=format(E'PR %s#%s（head %s）检查红了，分类：%s。\n原因：%s\n下一步：%s',
    s.repo_id,s.pr_number,left(s.head_sha,12),
    case when s.kind='fix' then '要修' else '差手续' end,
    coalesce((select string_agg(e,'、') from jsonb_array_elements_text(s.reasons) e),'（无）'),
    case when s.kind='fix' then '修好后 push 新 head，用新 head 续期认领。'
      else '在 Whimwren 侧补齐：authorize_head / 独立审核回执，或重新认领。' end);
  insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
  values(s.user_id,b.id,s.context_key,'agent_message_send','agent_message',v_message::text,1,
    jsonb_build_object('receipt_kind','AGENT_MESSAGE_SENT','message_id',v_message,'thread_id',v_message,'kind','info',
      'to_claim_id',s.claim_id,'to_binding_id',s.holder_binding_id,'to_session_ref',s.holder_session_ref,
      'refs',to_jsonb(v_refs),'source','red_pr_report','subject_chars',char_length(v_subject),
      'body_chars',char_length(v_body)))
  returning id into v_receipt;
  insert into whimwren_private.agent_messages_v1(message_id,user_id,context_key,thread_id,kind,sender_binding_id,
    to_claim_id,to_binding_id,to_session_ref,subject,body,refs,idempotency_key,request_hash,created_at,expires_at,receipt_id)
  values(v_message,s.user_id,s.context_key,v_message,'info',b.id,s.claim_id,s.holder_binding_id,s.holder_session_ref,
    v_subject,v_body,v_refs,v_idem,encode(extensions.digest(v_body,'sha256'),'hex'),v_now,
    v_now+make_interval(secs=>(whimwren_private.agent_message_profile_v1()->>'retention_seconds')::integer),v_receipt);
  return true;
end $$;

-- The CI tick's report. A binding with the ci-admission role for its user may
-- state one PR's red/green; everything else is answered, not refused, so a
-- stray call never breaks the tick.
create or replace function public.whimwren_red_pr_report_v1(p_token_hash text,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_binding public.whimwren_agent_bindings%rowtype;
  v_scope text:=coalesce(p_input->>'scope','global');
  v_repo text; v_pr bigint; v_head text; v_draft boolean; v_red boolean; v_kind text; v_reasons jsonb;
  v_task uuid; v_claim whimwren_private.work_claims_v1%rowtype;
  v_row whimwren_private.red_pr_states_v1%rowtype;
  v_now timestamptz:=clock_timestamp(); v_changed boolean:=false; v_notified boolean:=false;
begin
  if jsonb_typeof(p_input) is distinct from 'object'
      or exists(select 1 from jsonb_object_keys(p_input) k
        where k not in ('repository','pr_number','head_sha','draft','red','kind','reasons','scope')) then
    raise exception 'red_pr_report_input_invalid' using errcode='22023'; end if;
  v_repo:=lower(nullif(btrim(coalesce(p_input->>'repository','')),''));
  if v_repo is null or v_repo !~ '^[a-z0-9_.-]{1,100}/[a-z0-9_.-]{1,100}$'
      or jsonb_typeof(p_input->'pr_number') is distinct from 'number'
      or coalesce(p_input->>'pr_number','') !~ '^[0-9]{1,10}$'
      or jsonb_typeof(p_input->'head_sha') is distinct from 'string'
      or lower(coalesce(p_input->>'head_sha','')) !~ '^[0-9a-f]{40}$'
      or (p_input ? 'draft' and jsonb_typeof(p_input->'draft') is distinct from 'boolean')
      or jsonb_typeof(p_input->'red') is distinct from 'boolean' then
    raise exception 'red_pr_report_input_invalid' using errcode='22023'; end if;
  v_pr:=(p_input->>'pr_number')::bigint; v_head:=lower(p_input->>'head_sha');
  v_draft:=coalesce((p_input->>'draft')::boolean,false); v_red:=(p_input->>'red')::boolean;
  if v_red then
    if jsonb_typeof(p_input->'kind') is distinct from 'string'
        or p_input->>'kind' not in ('fix','formality')
        or jsonb_typeof(p_input->'reasons') is distinct from 'array'
        or jsonb_array_length(p_input->'reasons')>20
        or exists(select 1 from jsonb_array_elements(p_input->'reasons') r
          where jsonb_typeof(r) is distinct from 'string' or char_length(r #>> '{}')>200) then
      raise exception 'red_pr_report_input_invalid' using errcode='22023'; end if;
    v_kind:=p_input->>'kind';
    v_reasons:=coalesce((select jsonb_agg(r order by ord) from jsonb_array_elements(p_input->'reasons')
      with ordinality t(r,ord)),'[]'::jsonb);
  end if;
  v_binding:=whimwren_private.resolve_binding(p_token_hash,'context:read',v_scope);
  if not exists(select 1 from jsonb_array_elements(whimwren_private.binding_role_holders_v1(
        v_binding.user_id,'ci-admission','{}'::uuid[])) x
      where (x->>'binding_id')::uuid=v_binding.id
        and (x->>'purpose' is null or x->>'purpose' in ('resident-node','unspecified'))
        and (x->>'effective_at')::timestamptz<=v_now) then
    return jsonb_build_object('status','ok','reported',false,'reason','admission_binding_required');
  end if;
  select t.task_id into v_task from whimwren_private.work_claim_pr_task_bindings_v1 t
    where t.user_id=v_binding.user_id and t.repo_id=v_repo and t.pr_number=v_pr
      and t.status in ('unknown','active');
  if v_task is null then
    -- No tracked Task for this PR (closed, merged, or never bound): no state
    -- may linger for it, whatever it was before.
    delete from whimwren_private.red_pr_states_v1
      where user_id=v_binding.user_id and repo_id=v_repo and pr_number=v_pr;
    return jsonb_build_object('status','ok','reported',false,'reason','not_tracked');
  end if;
  if not v_red then
    delete from whimwren_private.red_pr_states_v1
      where user_id=v_binding.user_id and repo_id=v_repo and pr_number=v_pr;
    return jsonb_build_object('status','ok','reported',true,'cleared',true);
  end if;
  select * into v_claim from whimwren_private.work_claims_v1 c
    where c.user_id=v_binding.user_id and c.task_id=v_task
    order by c.issued_at desc,c.claim_id desc limit 1;
  if not found then
    return jsonb_build_object('status','ok','reported',false,'reason','no_claim');
  end if;
  select * into v_row from whimwren_private.red_pr_states_v1
    where user_id=v_binding.user_id and repo_id=v_repo and pr_number=v_pr;
  if not found then
    insert into whimwren_private.red_pr_states_v1(user_id,repo_id,pr_number,head_sha,kind,reasons,task_id,
      claim_id,first_red_lease_version,holder_binding_id,holder_session_ref,context_key,draft,
      first_red_at,last_red_at)
    values(v_binding.user_id,v_repo,v_pr,v_head,v_kind,v_reasons,v_task,v_claim.claim_id,
      v_claim.lease_version,v_claim.holder_binding_id,v_claim.holder_session_ref,v_claim.context_key,v_draft,
      v_now,v_now);
    v_changed:=true;
  elsif v_row.head_sha<>v_head or v_row.kind<>v_kind or v_row.reasons<>v_reasons or v_row.draft<>v_draft then
    -- A new head, kind or reasons start a new episode: the 30-minute Owner
    -- clock and its once-per-episode push restart with it.
    update whimwren_private.red_pr_states_v1 set
      head_sha=v_head,kind=v_kind,reasons=v_reasons,draft=v_draft,task_id=v_task,claim_id=v_claim.claim_id,
      first_red_lease_version=v_claim.lease_version,holder_binding_id=v_claim.holder_binding_id,
      holder_session_ref=v_claim.holder_session_ref,context_key=v_claim.context_key,
      first_red_at=v_now,last_red_at=v_now,owner_notify_deferred=false,owner_notified_at=null
    where user_id=v_binding.user_id and repo_id=v_repo and pr_number=v_pr;
    v_changed:=true;
  else
    update whimwren_private.red_pr_states_v1 set
      last_red_at=v_now,task_id=v_task,claim_id=v_claim.claim_id,
      holder_binding_id=v_claim.holder_binding_id,holder_session_ref=v_claim.holder_session_ref,
      context_key=v_claim.context_key
    where user_id=v_binding.user_id and repo_id=v_repo and pr_number=v_pr;
  end if;
  if v_changed then
    select * into v_row from whimwren_private.red_pr_states_v1
      where user_id=v_binding.user_id and repo_id=v_repo and pr_number=v_pr;
    begin
      v_notified:=whimwren_private.red_pr_notice_v1(v_binding,v_row);
    exception when others then
      raise warning 'red_pr_notice_skipped: % %',sqlstate,sqlerrm;
    end;
  end if;
  return jsonb_build_object('status','ok','reported',true,'changed',v_changed,'notified',v_notified,'kind',v_kind);
end $$;

-- What the holder's session sees beside its answers: its own rows, live or
-- expired claims alike (an expired claim is exactly when the reminder matters).
-- "active": false lets the Worker stop asking for a minute, as response reminders do.
create or replace function public.whimwren_red_pr_reminders_v1(p_token_hash text,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare b public.whimwren_agent_bindings%rowtype; v_scope text:=p_input->>'scope';
  v_now timestamptz:=clock_timestamp(); v_count integer; v_items jsonb;
begin
  perform whimwren_private.intake_payload_cap_v1(p_input);
  if jsonb_typeof(p_input) is distinct from 'object'
      or exists(select 1 from jsonb_object_keys(p_input) k where k<>'scope')
      or (p_input ? 'scope' and jsonb_typeof(p_input->'scope') is distinct from 'string') then
    raise exception 'red_pr_reminders_input_invalid' using errcode='22023'; end if;
  -- A call that names no scope is asked about one this connection reads, as
  -- response reminders do; resolve_binding still decides.
  if v_scope is null then
    select case when 'global'=any(r.scopes) or '*'=any(r.scopes) then 'global' else r.scopes[1] end into v_scope
      from public.whimwren_agent_bindings x
      cross join lateral (select whimwren_private.binding_read_scopes_v2(x.user_id,x.id) scopes) r
      where x.token_hash=any(whimwren_private.credential_verifiers_v2(p_token_hash));
  end if;
  b:=whimwren_private.resolve_binding(p_token_hash,'context:read',coalesce(v_scope,'global'));
  select count(*) into v_count from whimwren_private.red_pr_states_v1 s
    where s.user_id=b.user_id and s.holder_binding_id=b.id;
  select coalesce(jsonb_agg(jsonb_build_object(
      'pr_ref',s.repo_id||'#'||s.pr_number::text,'kind',s.kind,'head_sha',s.head_sha,
      'reasons',s.reasons,'task_id',s.task_id,'claim_id',s.claim_id,'draft',s.draft,
      'lease_live',exists(select 1 from whimwren_private.work_claims_v1 c
        where c.claim_id=s.claim_id and c.status in ('ACTIVE','DRAINING') and c.expires_at>v_now),
      'first_red_at',to_char(s.first_red_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
      order by (s.kind='fix') desc,s.first_red_at,s.repo_id,s.pr_number),'[]'::jsonb)
    into v_items
    from (select * from whimwren_private.red_pr_states_v1 s
      where s.user_id=b.user_id and s.holder_binding_id=b.id
      order by (s.kind='fix') desc,s.first_red_at,s.repo_id,s.pr_number limit 5) s;
  return jsonb_build_object('status','ok','active',v_count>0,'red_pr_reminders',v_items);
end $$;

-- The Owner's 30-minute fix-red push, gateway-only, checked like
-- whimwren_client_advisory_notify_due_v1. One grace per episode: a claim
-- renewed after the first red is the holder still moving, so that episode's
-- push is skipped once and marked deferred.
create or replace function public.whimwren_red_pr_notify_due_v1(p_token_hash text,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_bearer text:=nullif(current_setting('request.headers',true),'')::jsonb->>'authorization';
  v_vapid whimwren_private.owner_notify_vapid_v1%rowtype;
  v_now timestamptz:=clock_timestamp();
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
    raise exception 'red_pr_notify_input_invalid' using errcode='22023'; end if;
  if p_input ? 'vapid' then
    insert into whimwren_private.owner_notify_vapid_v1(id,public_key,private_key)
      values(true,p_input->'vapid'->>'public_key',p_input->'vapid'->>'private_key')
      on conflict (id) do nothing;
  end if;
  select * into v_vapid from whimwren_private.owner_notify_vapid_v1 where id;
  update whimwren_private.red_pr_states_v1 s set owner_notify_deferred=true
    where s.kind='fix' and not s.draft and not s.owner_notify_deferred and s.owner_notified_at is null
      and s.first_red_at<=v_now-make_interval(mins=>30)
      and exists(select 1 from whimwren_private.work_claims_v1 c
        where c.claim_id=s.claim_id and c.lease_version>s.first_red_lease_version);
  return jsonb_build_object('status','ok',
    'vapid',case when v_vapid.id is null then null
      else jsonb_build_object('public_key',v_vapid.public_key,'private_key',v_vapid.private_key) end,
    'requests',coalesce((select jsonb_agg(jsonb_build_object(
        'request_id',s.repo_id||'#'||s.pr_number::text,
        'notice',jsonb_build_object('kind','red_pr',
          'title','红 PR：要修',
          'body',format(E'%s#%s（head %s）已红满 30 分钟，分类：要修。\n原因：%s',
            s.repo_id,s.pr_number,left(s.head_sha,12),
            coalesce((select string_agg(e,'、') from jsonb_array_elements_text(s.reasons) e),'（无）')),
          'pr_ref',s.repo_id||'#'||s.pr_number::text,'head_sha',s.head_sha,'reasons',s.reasons),
        'devices',(select jsonb_agg(jsonb_build_object(
            'endpoint',sub.endpoint,'p256dh',sub.p256dh,'auth',sub.auth)
            order by sub.created_at,sub.endpoint)
          from whimwren_private.owner_notify_subscriptions_v1 sub where sub.user_id=s.user_id))
        order by s.first_red_at,s.repo_id,s.pr_number)
      from whimwren_private.red_pr_states_v1 s
      where s.kind='fix' and not s.draft and not s.owner_notify_deferred and s.owner_notified_at is null
        and s.first_red_at<=v_now-make_interval(mins=>30)
        and not exists(select 1 from whimwren_private.red_pr_owner_notify_settings_v1 g
          where g.user_id=s.user_id and not g.enabled)
        and exists(select 1 from whimwren_private.owner_notify_subscriptions_v1 sub
          where sub.user_id=s.user_id)
      limit 50),'[]'::jsonb));
end $$;

-- What the push services answered, per PR: ok (delivered, the episode is
-- recorded), gone (404/410: the device is removed). request_id is "repo#pr".
create or replace function public.whimwren_red_pr_notify_report_v1(p_token_hash text,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_bearer text:=nullif(current_setting('request.headers',true),'')::jsonb->>'authorization';
  v_item jsonb; v_repo text; v_pr bigint; v_recorded integer:=0; v_now timestamptz:=clock_timestamp();
begin
  if current_setting('role',true) is distinct from 'whimwren_worker_gateway'
      or v_bearer is null or v_bearer !~* '^Bearer [^[:space:]]+$'
      or p_token_hash is distinct from encode(sha256(convert_to(substr(v_bearer,8),'UTF8')),'hex') then
    raise exception 'worker_gateway_required' using errcode='42501'; end if;
  perform whimwren_private.intake_payload_cap_v1(p_input);
  if jsonb_typeof(p_input) is distinct from 'object'
      or jsonb_typeof(p_input->'results') is distinct from 'array'
      or jsonb_array_length(p_input->'results')>50 then
    raise exception 'red_pr_notify_input_invalid' using errcode='22023'; end if;
  for v_item in select e from jsonb_array_elements(p_input->'results') e loop
    if jsonb_typeof(v_item) is distinct from 'object'
        or coalesce(v_item->>'request_id','') !~ '^[a-z0-9_.-]{1,100}/[a-z0-9_.-]{1,100}#[0-9]{1,10}$'
        or jsonb_typeof(coalesce(v_item->'ok','[]'::jsonb)) is distinct from 'array'
        or jsonb_typeof(coalesce(v_item->'gone','[]'::jsonb)) is distinct from 'array' then
      raise exception 'red_pr_notify_input_invalid' using errcode='22023'; end if;
    v_repo:=split_part(v_item->>'request_id','#',1); v_pr:=split_part(v_item->>'request_id','#',2)::bigint;
    if jsonb_array_length(coalesce(v_item->'ok','[]'::jsonb))>0 then
      update whimwren_private.red_pr_states_v1 set owner_notified_at=v_now
        where repo_id=v_repo and pr_number=v_pr and owner_notified_at is null;
      v_recorded:=v_recorded+1;
    end if;
    delete from whimwren_private.owner_notify_subscriptions_v1 s
      where s.endpoint in (select e from jsonb_array_elements_text(
        coalesce(v_item->'gone','[]'::jsonb)) e);
  end loop;
  return jsonb_build_object('status','ok','recorded',v_recorded);
end $$;

-- The Owner's own signed-in session turns the fix-red push on or off.
create or replace function public.whimwren_red_pr_notify_settings_v1(p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_owner uuid:=whimwren_private.authorization_owner_v12();
begin
  perform whimwren_private.intake_payload_cap_v1(p_input);
  if jsonb_typeof(p_input) is distinct from 'object'
      or (select array_agg(k order by k collate "C") from jsonb_object_keys(
          case when jsonb_typeof(p_input)='object' then p_input else '{}'::jsonb end) k)
        is distinct from array['enabled']
      or jsonb_typeof(p_input->'enabled') is distinct from 'boolean' then
    raise exception 'red_pr_notify_settings_invalid' using errcode='22023'; end if;
  insert into whimwren_private.red_pr_owner_notify_settings_v1(user_id,enabled)
    values(v_owner,(p_input->>'enabled')::boolean)
    on conflict (user_id) do update set enabled=excluded.enabled,updated_at=clock_timestamp();
  return jsonb_build_object('status','committed','enabled',(p_input->>'enabled')::boolean);
end $$;

revoke all on function whimwren_private.red_pr_notice_v1(
    public.whimwren_agent_bindings,whimwren_private.red_pr_states_v1),
  public.whimwren_red_pr_report_v1(text,jsonb),
  public.whimwren_red_pr_reminders_v1(text,jsonb),
  public.whimwren_red_pr_notify_due_v1(text,jsonb),
  public.whimwren_red_pr_notify_report_v1(text,jsonb)
  from public,anon,authenticated,service_role;
grant execute on function public.whimwren_red_pr_report_v1(text,jsonb) to anon;
do $grant$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='whimwren_worker_gateway') then
    grant execute on function public.whimwren_red_pr_reminders_v1(text,jsonb),
      public.whimwren_red_pr_notify_due_v1(text,jsonb),
      public.whimwren_red_pr_notify_report_v1(text,jsonb)
      to whimwren_worker_gateway;
  end if;
end $grant$;
revoke all on function public.whimwren_red_pr_notify_settings_v1(jsonb)
  from public,anon,service_role;
do $grant$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='whimwren_worker_gateway') then
    revoke all on function public.whimwren_red_pr_notify_settings_v1(jsonb)
      from whimwren_worker_gateway;
  end if;
end $grant$;
grant execute on function public.whimwren_red_pr_notify_settings_v1(jsonb) to authenticated;

-- The Worker asks through the OAuth door when the caller has no Binding token.
do $patch$
declare v_def text; v_anchor text:=$a$    else raise exception 'unknown_oauth_tool' using errcode='22023';$a$; v_count integer;
begin
  v_def:=replace(pg_catalog.pg_get_functiondef('public.whimwren_oauth_call(text,jsonb)'::regprocedure),E'\r\n',E'\n');
  v_count:=(length(v_def)-length(replace(v_def,v_anchor,'')))/length(v_anchor);
  if v_count<>1 then raise exception 'red_pr_report_patch_anchor (%)',v_count; end if;
  execute replace(v_def,v_anchor,$r$    when 'whimwren_red_pr_reminders' then return public.whimwren_red_pr_reminders_v1(v_binding.token_hash,v_input);
$r$||v_anchor);
end $patch$;
notify pgrst,'reload schema';
