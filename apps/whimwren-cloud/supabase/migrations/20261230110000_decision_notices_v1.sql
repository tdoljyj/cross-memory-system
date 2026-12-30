-- New Owner decisions reach the work they concern (Task eb115050, plan
-- "新决定自动通知" v0.4; Task 9dd5531b). Every piece of work (a Task, or the note
-- that carries a plan) keeps which decisions it has answered, each by id and
-- version. Four steps look at that list: claim or takeover, authorize_head,
-- closing a Task as completed, and writing a plan note. A fifth check asks a
-- Task or note that holds the Owner's own words which decision they belong to.
--
-- One setting per project: off (no row, today's behaviour, nothing recorded),
-- remind (nothing is refused; the list comes with the answer and is logged) and
-- block (the step is refused until every listed decision has an answer). Only
-- the Owner changes it, on the page. block cannot be chosen before
-- decision_notice_block_available_v1 says so: that is a later step, with the
-- Owner's own go-ahead.
--
-- Not checked: renew, checkpoint, handover between sessions, release, and
-- whatever the Owner does on the page or the system writes itself.
set local lock_timeout='5s';
set local check_function_bodies='off';

create table whimwren_private.decision_notice_settings_v1(
  user_id uuid not null references auth.users(id) on delete cascade,
  context_key text not null check(context_key='global' or context_key ~ '^project:[0-9a-f-]{36}$'),
  mode text not null check(mode in ('off','remind','block')),
  version bigint not null default 1 check(version>0),
  updated_at timestamptz not null default clock_timestamp(),
  receipt_id uuid,
  primary key(user_id,context_key));

-- When a piece of work was first checked decides how far back its list goes.
create table whimwren_private.decision_notice_subjects_v1(
  user_id uuid not null references auth.users(id) on delete cascade,
  subject_id uuid not null references public.whimwren_memories(id) on delete cascade,
  start_at timestamptz not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key(subject_id));

create table whimwren_private.decision_notice_answers_v1(
  answer_id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  subject_id uuid not null references public.whimwren_memories(id) on delete cascade,
  decision_id uuid not null references public.whimwren_memories(id) on delete cascade,
  decision_version bigint not null check(decision_version>0),
  answer text not null check(answer in ('changed','later','unrelated')),
  note text not null check(length(note) between 1 and 500),
  left_to text check(length(left_to) between 1 and 200),
  gate text not null, gate_rank integer not null check(gate_rank between 1 and 3),
  binding_id uuid references public.whimwren_agent_bindings(id) on delete set null,
  created_at timestamptz not null default clock_timestamp());
create index decision_notice_answers_subject_v1
  on whimwren_private.decision_notice_answers_v1(subject_id,decision_id,decision_version);

-- What the checks saw, to review before block is opened. Kept for 30 days.
create table whimwren_private.decision_notice_log_v1(
  log_id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  context_key text not null, subject_id uuid, gate text not null, mode text not null,
  would_refuse boolean not null, open_count integer not null default 0,
  open_refs jsonb not null default '[]', owner_decision text,
  binding_id uuid, created_at timestamptz not null default clock_timestamp());
create index decision_notice_log_time_v1 on whimwren_private.decision_notice_log_v1(created_at);

-- Which version of a decision last changed what it says, and when.
create table whimwren_private.decision_notice_decisions_v1(
  decision_id uuid primary key references public.whimwren_memories(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  canonical_scope text not null, notice_version bigint not null, changed_at timestamptz not null);
create index decision_notice_decisions_recent_v1
  on whimwren_private.decision_notice_decisions_v1(user_id,canonical_scope,changed_at);

do $tables$ declare t text; begin
  foreach t in array array['settings','subjects','answers','log','decisions'] loop
    execute format('alter table whimwren_private.decision_notice_%s_v1 enable row level security',t);
    execute format('revoke all on whimwren_private.decision_notice_%s_v1 from public, anon, authenticated, service_role, clued_worker_gateway',t);
  end loop;
end $tables$;

create function whimwren_private.decision_notice_track_v1() returns trigger
language plpgsql security definer set search_path='' as $$
declare v_new boolean:=tg_op='INSERT';
begin
  if new.authority is distinct from 'user_explicit' then return null; end if;
  if not v_new then
    v_new:=old.record_type is distinct from new.record_type or old.authority is distinct from new.authority
      or old.canonical_scope is distinct from new.canonical_scope
      or (old.lifecycle_status is distinct from 'active' and new.lifecycle_status='active');
    if not v_new and ((old.title is not distinct from new.title and old.content is not distinct from new.content)
        or coalesce(pg_catalog.current_setting('whimwren.decision_wording_only',true),'')=new.id::text) then
      return null; end if;
  end if;
  insert into whimwren_private.decision_notice_decisions_v1(decision_id,user_id,canonical_scope,notice_version,changed_at)
  values(new.id,new.user_id,coalesce(nullif(new.canonical_scope,''),
      case when new.project_id is null then 'global' else 'project:'||new.project_id::text end),
    greatest(new.version,1),pg_catalog.clock_timestamp())
  on conflict(decision_id) do update set user_id=excluded.user_id,canonical_scope=excluded.canonical_scope,
    notice_version=excluded.notice_version,changed_at=excluded.changed_at;
  return null;
end $$;
create trigger decision_notice_track_v1 after insert or update on public.whimwren_memories
  for each row when (new.record_type='decision') execute function whimwren_private.decision_notice_track_v1();
insert into whimwren_private.decision_notice_decisions_v1(decision_id,user_id,canonical_scope,notice_version,changed_at)
  select m.id,m.user_id,coalesce(nullif(m.canonical_scope,''),
      case when m.project_id is null then 'global' else 'project:'||m.project_id::text end),
    greatest(m.version,1),coalesce(m.content_changed_at,m.updated_at,m.created_at)
  from public.whimwren_memories m where m.record_type='decision' and m.authority='user_explicit'
  on conflict(decision_id) do nothing;

create function whimwren_private.decision_notice_block_available_v1() returns boolean
language sql immutable set search_path='' as $$ select false $$;

create function whimwren_private.decision_notice_mode_v1(p_user uuid,p_scope text) returns text
language sql stable security definer set search_path='' as $$
  select coalesce((select s.mode from whimwren_private.decision_notice_settings_v1 s
    where s.user_id=p_user and s.context_key=p_scope),'off')
$$;

-- Fixed at the first check: three days back; for a plan note that already
-- exists, from its last change, at most seven days.
create function whimwren_private.decision_notice_start_v1(p_user uuid,p_subject uuid,p_plan boolean) returns timestamptz
language plpgsql security definer set search_path='' as $$
declare v_now timestamptz:=pg_catalog.clock_timestamp(); v_start timestamptz; v_changed timestamptz;
begin
  if p_subject is null then return v_now-interval '3 days'; end if;
  select s.start_at into v_start from whimwren_private.decision_notice_subjects_v1 s
    where s.subject_id=p_subject and s.user_id=p_user;
  if found then return v_start; end if;
  v_start:=v_now-interval '3 days';
  if p_plan then
    select coalesce(m.content_changed_at,m.updated_at) into v_changed from public.whimwren_memories m
      where m.id=p_subject and m.user_id=p_user;
    v_start:=greatest(coalesce(v_changed,v_start),v_now-interval '7 days');
  end if;
  insert into whimwren_private.decision_notice_subjects_v1(user_id,subject_id,start_at)
    values(p_user,p_subject,v_start) on conflict(subject_id) do nothing;
  return v_start;
end $$;

-- The decisions this work has not answered. p_rank: 1 claim, 2 authorize_head,
-- 3 close or plan note, null for "no answer at all". "later" holds for the step
-- it was given at and the ones before it; at step 3 it must name who takes it.
create function whimwren_private.decision_notice_open_v1(p_user uuid,p_scopes text[],p_scope text,p_subject uuid,
  p_start timestamptz,p_rank integer) returns table(ref text,decision_id uuid,decision_version bigint,visible boolean,
  changed_at timestamptz,item jsonb)
language sql stable security definer set search_path='' as $$
  select d.decision_id::text||'@'||d.notice_version,d.decision_id,d.notice_version,
    p_scopes is null or d.canonical_scope=any(p_scopes),d.changed_at,
    jsonb_strip_nulls(jsonb_build_object('ref',d.decision_id::text||'@'||d.notice_version,
      'title',left(coalesce(nullif(btrim(m.title),''),m.content,''),120),'scope',d.canonical_scope,
      'changed_at',d.changed_at,
      'replaces',case when jsonb_typeof(m.relations->'supersedes')='array'
        and jsonb_array_length(m.relations->'supersedes')>0 then m.relations->'supersedes' end,
      'previous_answer',(select jsonb_strip_nulls(jsonb_build_object('answer',a.answer,'note',left(a.note,200),
          'left_to',a.left_to,'decision_version',a.decision_version))
        from whimwren_private.decision_notice_answers_v1 a where a.subject_id=p_subject and a.decision_id=d.decision_id
        order by a.answer_id desc limit 1)))
  from whimwren_private.decision_notice_decisions_v1 d join public.whimwren_memories m on m.id=d.decision_id
  where d.user_id=p_user and d.canonical_scope in (p_scope,'global') and d.changed_at>=p_start
    and m.lifecycle_status='active' and m.authority='user_explicit' and m.record_type='decision'
    and not exists(select 1 from whimwren_private.decision_notice_answers_v1 a
      where a.subject_id=p_subject and a.decision_id=d.decision_id and a.decision_version=d.notice_version
        and (p_rank is null or a.answer<>'later' or (a.gate_rank>=p_rank and (p_rank<3 or a.left_to is not null))))
  order by d.changed_at desc,d.decision_id limit 200
$$;

-- decision_answers as sent: {"answers":[one row per ref],"faults":[...]}.
create function whimwren_private.decision_notice_parse_v1(p_input jsonb) returns jsonb
language plpgsql immutable set search_path='' as $$
declare v_raw jsonb:=p_input->'decision_answers'; e jsonb; r jsonb; v_note text; v_left text;
  v_rows jsonb:='[]'; v_faults jsonb:='[]'; v_index integer:=-1;
begin
  if v_raw is null or v_raw='null'::jsonb then return jsonb_build_object('answers',v_rows,'faults',v_faults); end if;
  if jsonb_typeof(v_raw)<>'array' or jsonb_array_length(v_raw)>50 then
    return jsonb_build_object('answers',v_rows,'faults',jsonb_build_array('decision_answers must be a list of at most 50 entries')); end if;
  for e in select x from jsonb_array_elements(v_raw) x loop
    v_index:=v_index+1;
    if jsonb_typeof(e)<>'object' or coalesce(e->>'answer','') not in ('changed','later','unrelated')
      or jsonb_typeof(e->'decisions') is distinct from 'array' or jsonb_typeof(e->'note') is distinct from 'string'
      or length(btrim(e->>'note')) not between 1 and 500
      or (e ? 'left_to' and e->'left_to'<>'null'::jsonb and (jsonb_typeof(e->'left_to')<>'string'
        or length(btrim(e->>'left_to')) not between 1 and 200)) then
      v_faults:=v_faults||jsonb_build_array('decision_answers['||v_index||
        '] needs decisions (a list of refs), answer (changed, later or unrelated) and note (1 to 500 characters)');
      continue; end if;
    -- A private key has no place in a stored answer.
    v_note:=regexp_replace(btrim(e->>'note'),'(whimwren|clued)_lk_[0-9a-f]{64}','[removed]','gi');
    v_left:=regexp_replace(btrim(e->>'left_to'),'(whimwren|clued)_lk_[0-9a-f]{64}','[removed]','gi');
    for r in select x from jsonb_array_elements(e->'decisions') x loop
      if jsonb_typeof(r)<>'string' or (r#>>'{}') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}@[0-9]{1,18}$' then
        v_faults:=v_faults||jsonb_build_array('decision_answers['||v_index||
          '].decisions takes refs exactly as listed: <decision id>@<version>');
      else v_rows:=v_rows||jsonb_build_array(jsonb_build_object('ref',lower(r#>>'{}'),
          'decision_id',lower(split_part(r#>>'{}','@',1)),'version',split_part(r#>>'{}','@',2)::bigint,
          'answer',e->>'answer','note',v_note,'left_to',v_left)); end if;
      exit when jsonb_array_length(v_rows)>500;
    end loop;
  end loop;
  return jsonb_build_object('answers',v_rows,'faults',v_faults);
end $$;

create function whimwren_private.decision_notice_log_add_v1(p_user uuid,p_scope text,p_subject uuid,p_gate text,p_mode text,
  p_refuse boolean,p_refs jsonb,p_owner text,p_binding uuid) returns void
language plpgsql security definer set search_path='' as $$
begin
  delete from whimwren_private.decision_notice_log_v1 where created_at<pg_catalog.clock_timestamp()-interval '30 days';
  insert into whimwren_private.decision_notice_log_v1(user_id,context_key,subject_id,gate,mode,would_refuse,open_count,open_refs,
      owner_decision,binding_id)
    values(p_user,p_scope,p_subject,p_gate,p_mode,p_refuse,jsonb_array_length(p_refs),p_refs,p_owner,p_binding);
end $$;

-- One check. p_gate null: only the question which decision the Owner's words are.
create function whimwren_private.decision_notice_evaluate_v1(p_user uuid,p_binding uuid,p_scope text,p_subject uuid,
  p_gate text,p_words boolean,p_mode text,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_rank integer:=case p_gate when 'claim' then 1 when 'takeover' then 1 when 'authorize_head' then 2
    when 'close' then 3 when 'plan_note' then 3 end;
  v_start timestamptz; v_scopes text[]; v_parsed jsonb; v_kept jsonb:='[]'; v_ignored jsonb:='[]'; v_unnamed jsonb:='[]';
  v_items jsonb:='[]'; v_refs jsonb:='[]'; v_covered text[]:='{}'; v_hidden integer:=0; v_earlier jsonb; a jsonb; o record;
  v_open boolean:=false; v_words text; v_asked text:=p_input->>'owner_decision'; v_notice jsonb:='{}'; v_block jsonb;
  v_refuse boolean; v_code text;
begin
  if v_rank is not null then
    v_start:=whimwren_private.decision_notice_start_v1(p_user,p_subject,p_gate='plan_note');
    v_scopes:=whimwren_private.binding_read_scopes_v2(p_user,p_binding);
    v_parsed:=whimwren_private.decision_notice_parse_v1(p_input);
    for a in select x from jsonb_array_elements(v_parsed->'answers') x loop
      -- Bound to the version it was read at: an answer never covers a later change.
      if exists(select 1 from whimwren_private.decision_notice_decisions_v1 d where d.decision_id=(a->>'decision_id')::uuid
          and d.user_id=p_user and d.notice_version=(a->>'version')::bigint and d.canonical_scope in (p_scope,'global')
          and (v_scopes is null or d.canonical_scope=any(v_scopes))) then
        v_kept:=v_kept||jsonb_build_array(a);
        if v_rank=3 and a->>'answer'='later' and a->>'left_to' is null then v_unnamed:=v_unnamed||jsonb_build_array(a->'ref');
        else v_covered:=v_covered||(a->>'ref'); end if;
      else v_ignored:=v_ignored||jsonb_build_array(a->'ref'); end if;
    end loop;
    for o in select * from whimwren_private.decision_notice_open_v1(p_user,v_scopes,p_scope,p_subject,v_start,v_rank) loop
      if not o.visible then v_hidden:=v_hidden+1;
      elsif not (o.ref=any(v_covered)) then
        v_refs:=v_refs||to_jsonb(o.ref);
        if jsonb_array_length(v_items)<100 then v_items:=v_items||jsonb_build_array(o.item); end if;
      end if;
    end loop;
    v_open:=jsonb_array_length(v_refs)>0 or jsonb_array_length(v_parsed->'faults')>0;
    if v_open or v_hidden>0 or jsonb_array_length(v_ignored)>0 then
      v_block:=jsonb_build_object('status',case when not v_open then 'answered' when p_mode='block' then 'answer_required'
          else 'please_answer' end,'count',jsonb_array_length(v_refs),'items',v_items)
        ||case when v_hidden>0 then jsonb_build_object('hidden_count',v_hidden) else '{}'::jsonb end
        ||case when jsonb_array_length(v_ignored)>0 then jsonb_build_object('ignored',v_ignored) else '{}'::jsonb end
        ||case when jsonb_array_length(v_unnamed)>0 then jsonb_build_object('later_needs_left_to',v_unnamed) else '{}'::jsonb end
        ||case when jsonb_array_length(v_parsed->'faults')>0 then jsonb_build_object('faults',v_parsed->'faults') else '{}'::jsonb end
        ||case when v_open then jsonb_build_object('how_to_answer',
            'Read each listed decision, then send decision_answers: [{"decisions":["<ref>"],"answer":"changed | later | unrelated","note":"what you changed, where it will be done, or why it does not apply"}]. One entry can list several refs.'
            ||case when v_rank=3 then ' Here "later" also needs left_to: the Task or version that takes it.' else '' end) else '{}'::jsonb end;
      v_notice:=v_notice||jsonb_build_object('new_decisions',v_block);
    end if;
    if v_rank=1 and p_subject is not null then
      select jsonb_agg(y.j order by y.answer_id desc) into v_earlier from (
        select x.answer_id,jsonb_strip_nulls(jsonb_build_object('ref',x.decision_id::text||'@'||x.decision_version,
            'title',left(coalesce(nullif(btrim(m.title),''),m.content,''),120),'answer',x.answer,'note',left(x.note,200),
            'left_to',x.left_to,'answered_at',x.created_at)) j
          from (select distinct on (n.decision_id) n.* from whimwren_private.decision_notice_answers_v1 n
            where n.subject_id=p_subject order by n.decision_id,n.answer_id desc) x
          join public.whimwren_memories m on m.id=x.decision_id
          where v_scopes is null or m.canonical_scope=any(v_scopes)
          order by x.answer_id desc limit 20) y;
      if v_earlier is not null then v_notice:=v_notice||jsonb_build_object('earlier_answers',v_earlier); end if;
    end if;
  end if;
  if p_words then
    if v_asked='not_a_decision' then v_words:='not_a_decision';
    elsif v_asked ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
      v_words:=case when exists(select 1 from public.whimwren_memories m where m.id=v_asked::uuid and m.user_id=p_user
        and m.record_type='decision' and m.authority='user_explicit' and m.lifecycle_status='active'
        and (coalesce(whimwren_private.binding_read_scopes_v2(p_user,p_binding),array[m.canonical_scope]) @> array[m.canonical_scope]))
        then 'linked' else 'not_found' end;
    else v_words:=case when coalesce(v_asked,'')='' then 'missing' else 'not_found' end; end if;
    if v_words in ('missing','not_found') then
      v_notice:=v_notice||jsonb_build_object('owner_decision',jsonb_build_object(
        'status',case when p_mode='block' then 'answer_required' else 'please_answer' end,'reason',v_words,
        'how_to_answer','These are the Owner''s own words. If they decide something, record that as a decision first and send owner_decision: "<that decision''s id>". If they decide nothing, send owner_decision: "not_a_decision".')); end if;
  end if;
  v_refuse:=v_open or coalesce(v_words in ('missing','not_found'),false);
  v_code:=case when v_open then 'decision_answers_required' when v_refuse then 'owner_decision_required' end;
  if v_refuse or v_words is not null then
    perform whimwren_private.decision_notice_log_add_v1(p_user,p_scope,p_subject,coalesce(p_gate,'owner_words'),p_mode,v_refuse,v_refs,
      v_words,p_binding); end if;
  return jsonb_build_object('mode',p_mode,'gate',p_gate,'rank',v_rank,'start_at',v_start,'refuse',v_refuse and p_mode='block',
    'error_code',v_code,'answers',v_kept,'notice',v_notice);
end $$;

-- Null when the project has it off. remind never stops the step, not even by
-- its own failure; a failing block does, so nothing passes unseen.
create function whimwren_private.decision_notice_check_v1(p_user uuid,p_binding uuid,p_scope text,p_subject uuid,p_gate text,
  p_words boolean,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_mode text:=whimwren_private.decision_notice_mode_v1(p_user,p_scope);
begin
  if v_mode='off' then return null; end if;
  if v_mode='block' then
    return whimwren_private.decision_notice_evaluate_v1(p_user,p_binding,p_scope,p_subject,p_gate,p_words,v_mode,p_input); end if;
  begin
    return whimwren_private.decision_notice_evaluate_v1(p_user,p_binding,p_scope,p_subject,p_gate,p_words,v_mode,p_input);
  exception when others then
    return jsonb_build_object('mode',v_mode,'refuse',false,'answers','[]'::jsonb,
      'notice',jsonb_build_object('new_decisions',jsonb_build_object('status','unavailable')));
  end;
end $$;

create function whimwren_private.decision_notice_refusal_v1(p_check jsonb) returns jsonb
language sql immutable set search_path='' as $$
  select (p_check->'notice')||jsonb_build_object('next_step','Nothing was done. '||case when p_check->>'error_code'='owner_decision_required'
    then 'Follow owner_decision.how_to_answer' else 'Follow new_decisions.how_to_answer'||
      case when p_check->'notice' ? 'owner_decision' then ' and owner_decision.how_to_answer' else '' end end
    ||', then send this call again with those fields and a new idempotency_key.')
$$;

-- After the step: its answers go in with it, and the list goes out with it.
create function whimwren_private.decision_notice_finish_v1(p_user uuid,p_binding uuid,p_subject uuid,p_check jsonb,p_result jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
begin
  if p_check is null or p_result->>'status' is distinct from 'committed' then return p_result; end if;
  begin
    if p_subject is not null and p_check->>'rank' is not null then
      insert into whimwren_private.decision_notice_subjects_v1(user_id,subject_id,start_at)
        values(p_user,p_subject,(p_check->>'start_at')::timestamptz) on conflict(subject_id) do nothing;
      insert into whimwren_private.decision_notice_answers_v1(user_id,subject_id,decision_id,decision_version,answer,note,left_to,
          gate,gate_rank,binding_id)
        select p_user,p_subject,(a->>'decision_id')::uuid,(a->>'version')::bigint,a->>'answer',a->>'note',a->>'left_to',
          p_check->>'gate',(p_check->>'rank')::integer,p_binding
        from jsonb_array_elements(p_check->'answers') with ordinality x(a,n) order by n;
    end if;
  exception when others then
    if p_check->>'mode'='block' then raise; end if;
    return p_result||jsonb_build_object('new_decisions',jsonb_build_object('status','unavailable'));
  end;
  return p_result||(p_check->'notice');
end $$;

create function whimwren_private.decision_notice_record_check_v1(p_user uuid,p_binding uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare m public.whimwren_memories%rowtype; v_op text:=p_input->>'operation'; v_type text:=p_input->>'record_type';
  v_scope text:=p_input->>'scope'; v_mutation jsonb:=coalesce(p_input->'mutation','{}'); v_gate text; v_words boolean:=false;
  v_wording boolean:=v_op='update' and v_type='decision' and p_input->'wording_only'='true'::jsonb; v_kind text; v_title text;
begin
  -- Read by the trigger that notes when a decision changed; cleared right after the write.
  perform pg_catalog.set_config('whimwren.decision_wording_only',case when v_wording then lower(p_input->>'id') else '' end,true);
  if p_binding is null then return null; end if;
  -- A change of wording is noted whatever this scope's setting: a decision made
  -- in one scope is also asked about in others.
  if not v_wording and whimwren_private.decision_notice_mode_v1(p_user,coalesce(v_scope,''))='off' then return null; end if;
  -- The same request again gets its first answer, whatever has been decided since.
  if exists(select 1 from public.whimwren_audit_receipts r where r.user_id=p_user and r.operation_family='record_mutation'
      and r.idempotency_key=btrim(coalesce(p_input->>'idempotency_key','')) and r.owns_idempotency_key) then return null; end if;
  if jsonb_typeof(v_mutation)<>'object' then return null; end if;
  if v_op<>'create' then
    if coalesce(p_input->>'id','') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then return null; end if;
    select * into m from public.whimwren_memories x where x.id=(p_input->>'id')::uuid and x.user_id=p_user;
    -- Wrong target or state: the write itself says what is wrong.
    if not found or m.lifecycle_status is distinct from 'active' or m.canonical_scope is distinct from v_scope
      or m.record_type is distinct from v_type then return null; end if;
  end if;
  if v_wording then
    begin
      perform whimwren_private.decision_notice_log_add_v1(p_user,v_scope,m.id,'wording_only',
        whimwren_private.decision_notice_mode_v1(p_user,v_scope),false,'[]'::jsonb,null,p_binding);
    exception when others then null; end;
    return null; end if;
  if v_op='close' and v_type='task' and p_input->>'lifecycle_status'='completed' then v_gate:='close';
  elsif v_op in ('create','update') then
    v_title:=case when v_mutation ? 'title' then nullif(btrim(v_mutation->>'title'),'') else m.title end;
    if v_type='note' then
      v_kind:=case when jsonb_typeof(v_mutation->'type_fields')='object' and (v_mutation->'type_fields' ? 'note_kind'
          or p_input->>'field_mode'='replace') then v_mutation#>>'{type_fields,note_kind}' else m.type_fields->>'note_kind' end;
      -- Both, because a plan has been written under another kind before.
      if v_kind='proposal' or position('方案' in coalesce(v_title,''))>0 then v_gate:='plan_note'; end if;
    end if;
    v_words:=v_type in ('task','note') and p_input->>'authority'='user_explicit' and (v_op='create'
      or v_title is distinct from m.title
      or (v_mutation ? 'content' and v_mutation->>'content' is distinct from m.content));
  end if;
  if v_gate is null and not v_words then return null; end if;
  return whimwren_private.decision_notice_check_v1(p_user,p_binding,v_scope,m.id,v_gate,v_words,p_input);
end $$;

create function whimwren_private.decision_notice_record_finish_v1(p_user uuid,p_binding uuid,p_input jsonb,p_check jsonb,p_result jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_id text:=coalesce(p_input->>'id',p_result#>>'{target_refs,0,id}',p_result#>>'{supplemental,record,id}');
begin
  perform pg_catalog.set_config('whimwren.decision_wording_only','',true);
  if p_check is null then return p_result; end if;
  return whimwren_private.decision_notice_finish_v1(p_user,p_binding,
    case when v_id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then v_id::uuid end,p_check,p_result);
end $$;

-- authorize_head asks only the holder with the current key and version, and not
-- for a request it has already answered. The merge train carries an
-- authorization over to its own commits without coming through here.
create function whimwren_private.decision_notice_authorize_head_v1(b public.whimwren_agent_bindings,p_token_hash text,p_input jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_input jsonb:=p_input-'decision_answers'; v_scope text:=coalesce(p_input->>'scope','global');
  c whimwren_private.work_claims_v1%rowtype; v_check jsonb;
begin
  if whimwren_private.decision_notice_mode_v1(b.user_id,v_scope)<>'off'
    and coalesce(p_input->>'claim_id','') ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
    select * into c from whimwren_private.work_claims_v1 w where w.user_id=b.user_id
      and w.claim_id=(p_input->>'claim_id')::uuid and w.context_key=v_scope;
    if found and c.status='ACTIVE' and c.expires_at>pg_catalog.clock_timestamp()
      and whimwren_private.work_claim_execution_key_error_v1(c,b.id,p_input->>'lease_key') is null
      and p_input->>'fence'=c.fence::text and p_input->>'lease_version'=c.lease_version::text
      and not exists(select 1 from whimwren_private.work_claim_head_authorizations_v1 a where a.user_id=b.user_id
        and a.claim_id=c.claim_id and a.execution_epoch=c.execution_epoch and a.idempotency_key=p_input->>'idempotency_key') then
      v_check:=whimwren_private.decision_notice_check_v1(b.user_id,b.id,v_scope,c.task_id,'authorize_head',false,p_input);
      if v_check->'refuse'='true'::jsonb then
        return whimwren_private.work_claim_reject_log_v1(b,v_scope,c.task_id,c.claim_id,'work_claim_renew',v_check->>'error_code',
          whimwren_private.decision_notice_refusal_v1(v_check)); end if;
    end if;
  end if;
  return whimwren_private.decision_notice_finish_v1(b.user_id,b.id,c.task_id,v_check,
    whimwren_private.work_claim_authorize_head_v1(p_token_hash,v_input));
end $$;

-- What this connection's live claims have not answered yet: titles of the
-- newest p_limit, the total, and a number per Task.
create function whimwren_private.decision_notice_live_v1(p_user uuid,p_binding uuid,p_scope text,p_task uuid,p_limit integer)
returns jsonb language sql stable security definer set search_path='' as $$
  with work as (select distinct c.task_id,coalesce(s.start_at,pg_catalog.clock_timestamp()-interval '3 days') start_at
      from whimwren_private.work_claims_v1 c
      left join whimwren_private.decision_notice_subjects_v1 s on s.subject_id=c.task_id
      where c.user_id=p_user and c.holder_binding_id=p_binding and c.context_key=p_scope
        and c.status in ('ACTIVE','DRAINING') and c.expires_at>pg_catalog.clock_timestamp()
        and not whimwren_private.work_claim_hold_v1(c) and (p_task is null or c.task_id=p_task)),
    open as (select w.task_id,o.ref,o.changed_at,o.item from work w cross join lateral
      whimwren_private.decision_notice_open_v1(p_user,whimwren_private.binding_read_scopes_v2(p_user,p_binding),p_scope,
        w.task_id,w.start_at,null) o where o.visible),
    one as (select distinct on (ref) ref,changed_at,item from open order by ref)
  select case when exists(select 1 from one) then jsonb_build_object('status','for_information',
    'count',(select count(*) from one),
    'items',(select jsonb_agg(x.item-'previous_answer' order by x.changed_at desc) from (select * from one order by changed_at desc limit p_limit) x),
    'tasks',(select jsonb_agg(jsonb_build_object('task_id',t.task_id,'unanswered',t.n) order by t.task_id)
      from (select task_id,count(*) n from open group by task_id) t),
    'next_step','Read them now if they touch this work. You will be asked to answer each one at authorize_head and when the Task is closed.') end
$$;

create function whimwren_private.decision_notice_push_v1(p_token_hash text,p_kind text,p_scope text,p_result jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare b public.whimwren_agent_bindings%rowtype; v_user uuid; v_live jsonb; v_recent jsonb; v_hidden integer; v_count integer;
begin
  -- Off for everyone here: nothing more is read.
  if not exists(select 1 from whimwren_private.decision_notice_settings_v1 s where s.context_key=p_scope and s.mode<>'off') then
    return p_result; end if;
  b:=whimwren_private.resolve_binding(p_token_hash,'context:read',p_scope);
  if whimwren_private.decision_notice_mode_v1(b.user_id,p_scope)='off' then return p_result; end if;
  begin
    v_live:=whimwren_private.decision_notice_live_v1(b.user_id,b.id,p_scope,
      case when p_kind='renew' then (p_result#>>'{claim,task_id}')::uuid end,3);
    if p_kind<>'resume' then
      return case when v_live is null then p_result else p_result||jsonb_build_object('new_decisions',v_live) end; end if;
    select count(*) filter(where o.visible),count(*) filter(where not o.visible),
        jsonb_agg(o.item order by o.changed_at desc) filter(where o.visible and o.n<=5)
      into v_count,v_hidden,v_recent
      from (select x.*,row_number() over(partition by x.visible order by x.changed_at desc) n
        from whimwren_private.decision_notice_open_v1(b.user_id,whimwren_private.binding_read_scopes_v2(b.user_id,b.id),p_scope,
          null,pg_catalog.clock_timestamp()-interval '3 days',null) x) o;
    if v_count+v_hidden=0 and v_live is null then return p_result; end if;
    return p_result||jsonb_build_object('new_decisions',jsonb_build_object('status','for_information','window_days',3,'count',v_count,
        'more',greatest(v_count-5,0),'items',coalesce(v_recent,'[]'::jsonb),
        'next_step','Decided in the last 3 days. Read the ones that touch your work before you go on.')
      ||case when v_hidden>0 then jsonb_build_object('hidden_count',v_hidden) else '{}'::jsonb end
      ||case when v_live is not null then jsonb_build_object('tasks',v_live->'tasks') else '{}'::jsonb end);
  exception when others then
    return p_result||jsonb_build_object('new_decisions',jsonb_build_object('status','unavailable'));
  end;
exception when others then
  -- Whatever happens here, the call this sits next to is done.
  return p_result;
end $$;

-- The Owner's setting, on the page only.
create function whimwren_private.decision_notice_setting_view_v1(p_user uuid,p_scope text) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('context_key',p_scope,'mode',coalesce(s.mode,'off'),'version',coalesce(s.version,0),'updated_at',s.updated_at)
  from (select 1) one left join whimwren_private.decision_notice_settings_v1 s on s.user_id=p_user and s.context_key=p_scope
$$;

create function whimwren_private.decision_notice_setting_write_v1(p_user uuid,p_scope text,p_mode text,p_session text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_version bigint; v_receipt uuid;
begin
  if p_mode is null or p_mode not in ('off','remind','block') then raise exception 'decision_notice_setting_input_invalid' using errcode='22023'; end if;
  if p_mode='block' and not whimwren_private.decision_notice_block_available_v1() then
    return jsonb_build_object('status','rejected','error_code','decision_notice_block_not_available',
      'current',whimwren_private.decision_notice_setting_view_v1(p_user,p_scope)); end if;
  if p_scope<>'global' and not exists(select 1 from public.whimwren_projects p where p.user_id=p_user and 'project:'||p.id::text=p_scope) then
    raise exception 'project_not_found' using errcode='P0002'; end if;
  v_version:=(whimwren_private.decision_notice_setting_view_v1(p_user,p_scope)->>'version')::bigint+1;
  insert into public.whimwren_audit_receipts(user_id,context_key,operation,object_type,object_id,version,metadata)
    values(p_user,p_scope,'decision_notice_setting','decision_notice_setting',p_scope,v_version,
      jsonb_build_object('receipt_kind','DECISION_NOTICE_MODE_SET','mode',p_mode,'by',case when p_session is null then 'operator' else 'owner' end,
        'session_id',p_session)) returning id into v_receipt;
  insert into whimwren_private.decision_notice_settings_v1(user_id,context_key,mode,version,updated_at,receipt_id)
    values(p_user,p_scope,p_mode,v_version,pg_catalog.clock_timestamp(),v_receipt)
    on conflict(user_id,context_key) do update set mode=excluded.mode,version=excluded.version,updated_at=excluded.updated_at,
      receipt_id=excluded.receipt_id;
  return jsonb_build_object('status','committed','changed',true)||whimwren_private.decision_notice_setting_view_v1(p_user,p_scope);
end $$;

create function public.whimwren_decision_notice_setting_v1(p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_owner uuid:=whimwren_private.authorization_owner_v12();
begin
  if jsonb_typeof(p_input) is distinct from 'object' or p_input<>'{}'::jsonb then
    raise exception 'decision_notice_setting_input_invalid' using errcode='22023'; end if;
  return jsonb_build_object('status','ok','block_available',whimwren_private.decision_notice_block_available_v1(),'projects',
    (select coalesce(jsonb_agg(whimwren_private.decision_notice_setting_view_v1(v_owner,x.k)||jsonb_build_object('name',x.name)
        order by x.k='global' desc,x.name,x.k),'[]'::jsonb)
      from (select 'global' k,null::text name
        union all select 'project:'||p.id::text,p.name from public.whimwren_projects p where p.user_id=v_owner
          and p.merged_into_project_id is null and p.dismissed_at is null and p.closed_at is null) x));
end $$;

create function public.whimwren_decision_notice_setting_set_v1(p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_owner uuid:=whimwren_private.authorization_owner_v12(); v_session text:=whimwren_private.native_session_id_v1(); v_now jsonb;
begin
  if v_session is null then raise exception 'direct_human_session_required' using errcode='42501'; end if;
  if jsonb_typeof(p_input) is distinct from 'object' or p_input-array['context_key','mode','base_version']<>'{}'::jsonb
    or coalesce(p_input->>'context_key','') !~ '^(global|project:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$'
    or coalesce(p_input->>'mode','') not in ('off','remind','block')
    or coalesce(p_input->>'base_version','') !~ '^[0-9]{1,18}$' then
    raise exception 'decision_notice_setting_input_invalid' using errcode='22023'; end if;
  perform whimwren_private.work_claim_lock(v_owner);
  v_now:=whimwren_private.decision_notice_setting_view_v1(v_owner,p_input->>'context_key');
  if v_now->>'version'<>(p_input->>'base_version')::bigint::text then
    return jsonb_build_object('status','rejected','error_code','decision_notice_setting_version_conflict','current',v_now); end if;
  if v_now->>'mode'=p_input->>'mode' then return jsonb_build_object('status','committed','changed',false)||v_now; end if;
  return whimwren_private.decision_notice_setting_write_v1(v_owner,p_input->>'context_key',p_input->>'mode',v_session);
end $$;

do $patch$
declare p record; v_oid oid; v_def text; v_count integer;
begin
  for p in select * from (values
    -- 1. Records: before the write and after it.
    (10,'whimwren_private','record_mutation_with_terminal_guard',$a$declare v_result jsonb; v_open jsonb;$a$,
$r$declare v_result jsonb; v_open jsonb; v_notice jsonb;$r$),
    (11,'whimwren_private','record_mutation_with_terminal_guard',$a$  v_result:=whimwren_private.record_mutation_core(
    p_user_id,p_binding_id,p_input,p_received_payload_hash);$a$,
$r$  v_notice:=whimwren_private.decision_notice_record_check_v1(p_user_id,p_binding_id,p_input);
  if v_notice->'refuse'='true'::jsonb then
    return jsonb_build_object('status','rejected','error_code',v_notice->>'error_code')||whimwren_private.decision_notice_refusal_v1(v_notice); end if;
  v_result:=whimwren_private.record_mutation_core(
    p_user_id,p_binding_id,p_input,p_received_payload_hash);
  v_result:=whimwren_private.decision_notice_record_finish_v1(p_user_id,p_binding_id,p_input,v_notice,v_result);$r$),
    -- 2. Claim and takeover: before a place is taken, so a refusal costs none.
    (20,'public','whimwren_work_claim_v1',$a$  v_title text:=whimwren_private.work_claim_self_report_v1(p_input,'holder_session_title',200);
begin$a$,
$r$  v_title text:=whimwren_private.work_claim_self_report_v1(p_input,'holder_session_title',200);
  v_notice jsonb;
begin$r$),
    (21,'public','whimwren_work_claim_v1',$a$  v_result:=whimwren_private.work_claim_issue(v_binding,p_input,v_task,v_none,'work_claim');
  if v_result->>'status'='committed' then$a$,
$r$  v_notice:=whimwren_private.decision_notice_check_v1(v_binding.user_id,v_binding.id,v_scope,v_task.id,'claim',false,p_input);
  if v_notice->'refuse'='true'::jsonb then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,v_task.id,null,'work_claim',v_notice->>'error_code',
      whimwren_private.decision_notice_refusal_v1(v_notice)); end if;
  v_result:=whimwren_private.decision_notice_finish_v1(v_binding.user_id,v_binding.id,v_task.id,v_notice,
    whimwren_private.work_claim_issue(v_binding,p_input,v_task,v_none,'work_claim'));
  if v_result->>'status'='committed' then$r$),
    (22,'public','whimwren_work_takeover_v1',$a$  v_title text:=whimwren_private.work_claim_self_report_v1(p_input,'holder_session_title',200);
begin$a$,
$r$  v_title text:=whimwren_private.work_claim_self_report_v1(p_input,'holder_session_title',200);
  v_notice jsonb;
begin$r$),
    (23,'public','whimwren_work_takeover_v1',$a$  v_result:=whimwren_private.work_claim_issue(v_binding,p_input,v_task,v_old,'work_claim_takeover');
  if v_result->>'status'='committed' then$a$,
$r$  v_notice:=whimwren_private.decision_notice_check_v1(v_binding.user_id,v_binding.id,v_scope,v_task.id,'takeover',false,p_input);
  if v_notice->'refuse'='true'::jsonb then
    return whimwren_private.work_claim_reject_log_v1(v_binding,v_scope,v_task.id,v_old.claim_id,'work_claim_takeover',v_notice->>'error_code',
      whimwren_private.decision_notice_refusal_v1(v_notice)); end if;
  v_result:=whimwren_private.decision_notice_finish_v1(v_binding.user_id,v_binding.id,v_task.id,v_notice,
    whimwren_private.work_claim_issue(v_binding,p_input,v_task,v_old,'work_claim_takeover'));
  if v_result->>'status'='committed' then$r$),
    -- 3. authorize_head.
    (30,'whimwren_private','work_claim_renew_before_delivery_v1',
$a$    return whimwren_private.work_claim_authorize_head_v1(p_token_hash,p_input);$a$,
$r$    return whimwren_private.decision_notice_authorize_head_v1(b,p_token_hash,p_input);$r$),
    -- 4. The list next to a renewal, a checkpoint and a resume.
    (40,'public','whimwren_work_renew_v1',$a$  r:=whimwren_private.work_claim_renew_before_delivery_v1(p_token_hash,p_input);$a$,
$r$  r:=whimwren_private.work_claim_renew_before_delivery_v1(p_token_hash,p_input);
  if not (p_input ? 'action') and r->>'status'='committed' then
    r:=whimwren_private.decision_notice_push_v1(p_token_hash,'renew',coalesce(p_input->>'scope','global'),r); end if;$r$),
    (41,'public','whimwren_mcp_commit_checkpoint',$a$  exception when others then null;
  end;
  return v_result;$a$,
$r$  exception when others then null;
  end;
  if v_result->>'status'='committed' then
    v_result:=whimwren_private.decision_notice_push_v1(p_token_hash,'checkpoint',
      coalesce(nullif(btrim(coalesce(v_result->>'context_key',v_result->>'scope')),''),'global'),v_result); end if;
  return v_result;$r$),
    (42,'public','whimwren_mcp_restore',$a$  if jsonb_array_length(v_blocks)=0 then return v_result; end if;
  return v_result||jsonb_build_object('blocking_event_carriers',v_blocks);$a$,
$r$  if jsonb_array_length(v_blocks)>0 then v_result:=v_result||jsonb_build_object('blocking_event_carriers',v_blocks); end if;
  return whimwren_private.decision_notice_push_v1(p_token_hash,'resume',v_scope,v_result);$r$)
  ) x(ord,nsp,fn,anchor,replacement) order by ord loop
    select count(*),min(f.oid) into v_count,v_oid from pg_catalog.pg_proc f
      join pg_catalog.pg_namespace n on n.oid=f.pronamespace where n.nspname=p.nsp and f.proname=p.fn;
    if v_count<>1 then raise exception 'decision_notice_patch_function % % (%)',p.ord,p.fn,v_count; end if;
    v_def:=replace(pg_catalog.pg_get_functiondef(v_oid),E'\r\n',E'\n');
    v_count:=(length(v_def)-length(replace(v_def,p.anchor,'')))/length(p.anchor);
    if v_count<>1 then raise exception 'decision_notice_patch_anchor % % (%)',p.ord,p.fn,v_count; end if;
    execute replace(v_def,p.anchor,p.replacement);
  end loop;
end $patch$;

do $acl$ declare f record; begin
  for f in select p.oid::regprocedure sig,n.nspname from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
    where (n.nspname='whimwren_private' and p.proname like 'decision\_notice\_%')
      or (n.nspname='public' and p.proname like 'whimwren\_decision\_notice\_%') loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role, clued_worker_gateway',f.sig);
    if f.nspname='public' then execute format('grant execute on function %s to authenticated',f.sig); end if;
  end loop;
end $acl$;
notify pgrst,'reload schema';
