-- Independent review gate, batch 1 slice 1: receipts, gate switch, grant actions, verify payload
-- (Task 22c5a0ff-429f-4246-a7a1-4c74f15acb82; design: admission-review-gate proposal v2,
-- Note b7a46a91, and the claim brief of 2026-12-31; Chan approved the recommended options and
-- auto-approval of both new grant actions on 2026-12-31).
--
-- What this slice does, and its boundaries:
--   * A review receipt is written by the reviewer's own connection Binding and is bound to
--     repository + PR + exact head + base ref. claim_id is never self-reported: the server
--     resolves it from the PR -> Task binding and the Task's live claim. The head must already
--     carry an unrevoked head authorization for that claim and PR, so a receipt cannot be
--     pre-planted for a head nobody authorized.
--   * Separation is checked twice: at submit (reviewer is neither the claim holder nor any
--     unrevoked head authorizer of the claim) and again whenever the status is read, against
--     the holder and authorizers of that moment. A receipt whose reviewer has since become
--     the holder or an authorizer stops counting; it is not deleted.
--   * Findings stay out of the status answer and therefore out of CI: the status carries only
--     gate, verdict, the server-derived reviewer label and the receipt sequence. The author
--     (claim holder Binding) and the reviewer read the full text through the read door; every
--     other Binding reads a summary without findings. The Owner reads and voids through the
--     native functions below.
--   * The gate switch is Owner-only and defaults to off: nothing is refused by this slice.
--     Admission starts consulting the status in a later batch (warn first, then enforce).
--     While the section-8 "independent review allowed" setting is off, an enforce gate reads
--     back as warn, so the two switches cannot deadlock a PR.
--   * Two new Owner Grant actions, repo.pr_size_exception and repo.independent_review_waiver,
--     each cover exactly one resource repo:<owner>/<name>/<exact head>, once, to the
--     requesting Binding, for at most 24 hours, and are auto-approvable (Chan, 2026-12-31).
--     A waiver is not a review pass and is never reported as one; each triggered item needs
--     its own action, so a protected-change grant covers neither of these.
--   * The verify wrapper only appends independent_review to a default-action answer that
--     already carries a verdict. Every other action, and every field of the old answer, is
--     passed through unchanged.
set local lock_timeout='5s';
-- The release door may have opened a pending migration request in this transaction; fire its
-- deferred triggers before the ALTER TABLEs below (task 860d31b8).
set constraints all immediate;

-- 1. Tables -----------------------------------------------------------------------------------

create table whimwren_private.work_review_receipts_v1 (
  receipt_seq bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  claim_id uuid not null,
  task_id uuid not null,
  repository text not null check (repository ~ '^[a-z0-9_.-]{1,100}/[a-z0-9_.-]{1,100}$'),
  pr_number integer not null check (pr_number>=1),
  head_sha text not null check (head_sha ~ '^[0-9a-f]{40}$'),
  base_ref text not null check (char_length(base_ref) between 1 and 200 and base_ref !~ '[[:space:]]'),
  reviewer_binding_id uuid not null references public.whimwren_agent_bindings(id),
  verdict text not null check (verdict in ('pass','conditional_pass','fail')),
  findings_summary text not null check (char_length(findings_summary) between 200 and 20000),
  checked text[] not null default '{}'::text[] check (cardinality(checked)<=20),
  idempotency_key text not null check (char_length(idempotency_key) between 8 and 160),
  voided_at timestamptz,
  void_reason text check (void_reason is null
    or (char_length(void_reason) between 1 and 500 and void_reason ~ '\S')),
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  check ((voided_at is null)=(void_reason is null)),
  unique (user_id,reviewer_binding_id,idempotency_key)
);
create index work_review_receipts_v1_pr_idx
  on whimwren_private.work_review_receipts_v1(user_id,repository,pr_number,receipt_seq);
create index work_review_receipts_v1_claim_idx
  on whimwren_private.work_review_receipts_v1(user_id,claim_id,receipt_seq);
alter table whimwren_private.work_review_receipts_v1 enable row level security;
revoke all on whimwren_private.work_review_receipts_v1
  from public,anon,authenticated,service_role,clued_worker_gateway;

create table whimwren_private.independent_review_gate_settings_v1 (
  user_id uuid primary key references auth.users(id) on delete cascade,
  mode text not null check (mode in ('off','warn','enforce')),
  version bigint not null check (version>=1),
  updated_at timestamptz not null,
  receipt_id uuid not null
);
alter table whimwren_private.independent_review_gate_settings_v1 enable row level security;
revoke all on whimwren_private.independent_review_gate_settings_v1
  from public,anon,authenticated,service_role,clued_worker_gateway;

do $gateway_acl$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='whimwren_worker_gateway') then
    revoke all on whimwren_private.work_review_receipts_v1,
      whimwren_private.independent_review_gate_settings_v1 from whimwren_worker_gateway;
  end if;
end $gateway_acl$;

-- 2. Gate view, reviewer label, status ---------------------------------------------------------

-- No row is the default: off, version 0. An enforce gate reads back as warn while the
-- section-8 independent-review setting is off (its own default is on).
create function whimwren_private.independent_review_gate_view_v1(p_user uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object(
    'gate',coalesce(s.mode,'off'),
    'effective_gate',case when coalesce(s.mode,'off')='enforce'
        and exists(select 1 from whimwren_private.independent_review_settings_v1 x
          where x.user_id=p_user and not x.enabled)
      then 'warn' else coalesce(s.mode,'off') end,
    'version',coalesce(s.version,0),
    'default',s.user_id is null)
  from (select p_user as user_id) u
  left join whimwren_private.independent_review_gate_settings_v1 s on s.user_id=u.user_id
$$;

-- The reviewer is named by the server from the Binding row, never by a self-reported label.
create function whimwren_private.work_review_reviewer_label_v1(p_binding uuid) returns text
language sql stable security definer set search_path='' as $$
  select b.agent_name||' ('||b.vendor||')' from public.whimwren_agent_bindings b where b.id=p_binding
$$;

-- The admission-facing answer. Only unvoided receipts count, and a receipt stops counting
-- when its reviewer is the claim's current holder or any unrevoked head authorizer of the
-- claim (the admission-time separation re-check). Among receipts for the current head and
-- base, each reviewer counts by their latest one: any latest fail fails, and another
-- reviewer's pass does not clear it. Failing that, a pass, then a conditional pass, then a
-- pass or conditional pass for another head or base reads as stale. Findings never appear.
create function whimwren_private.work_review_status_v1(
  p_user uuid,p_claim_id uuid,p_repository text,p_pr_number integer,p_head_sha text,p_base_ref text)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare
  v_gate jsonb:=whimwren_private.independent_review_gate_view_v1(p_user);
  v_claim whimwren_private.work_claims_v1%rowtype;
  v_repo text:=lower(p_repository);
  r record;
  v_fail_seq bigint; v_fail_label text;
  v_pass_seq bigint; v_pass_label text;
  v_cond_seq bigint; v_cond_label text;
  v_stale_seq bigint; v_stale_label text; v_stale_head text;
begin
  if p_user is null or p_claim_id is null
      or coalesce(v_repo,'') !~ '^[a-z0-9_.-]{1,100}/[a-z0-9_.-]{1,100}$'
      or coalesce(p_pr_number,0)<1
      or coalesce(p_head_sha,'') !~ '^[0-9a-f]{40}$'
      or coalesce(char_length(p_base_ref),0) not between 1 and 200
      or p_base_ref ~ '[[:space:]]' then
    return v_gate||jsonb_build_object('verdict','unverifiable','reviewer_label',null,
      'receipt_seq',null,'reviewed_head',null);
  end if;
  select * into v_claim from whimwren_private.work_claims_v1 c
    where c.user_id=p_user and c.claim_id=p_claim_id;
  if not found then
    return v_gate||jsonb_build_object('verdict','unverifiable','reviewer_label',null,
      'receipt_seq',null,'reviewed_head',null);
  end if;

  for r in
    select x.receipt_seq,x.verdict,
      whimwren_private.work_review_reviewer_label_v1(x.reviewer_binding_id) as label
    from (select distinct on (y.reviewer_binding_id) y.*
      from whimwren_private.work_review_receipts_v1 y
      where y.user_id=p_user and y.repository=v_repo and y.pr_number=p_pr_number
        and y.voided_at is null and y.head_sha=p_head_sha and y.base_ref=p_base_ref
        and y.reviewer_binding_id<>v_claim.holder_binding_id
        and not exists(select 1 from whimwren_private.work_claim_head_authorizations_v1 a
          where a.user_id=p_user and a.claim_id=p_claim_id and a.revoked_at is null
            and a.binding_id=y.reviewer_binding_id)
      order by y.reviewer_binding_id,y.receipt_seq desc) x
    order by x.receipt_seq
  loop
    if r.verdict='fail' then v_fail_seq:=r.receipt_seq; v_fail_label:=r.label;
    elsif r.verdict='pass' then v_pass_seq:=r.receipt_seq; v_pass_label:=r.label;
    else v_cond_seq:=r.receipt_seq; v_cond_label:=r.label; end if;
  end loop;
  if v_fail_seq is not null then
    return v_gate||jsonb_build_object('verdict','failed','reviewer_label',v_fail_label,
      'receipt_seq',v_fail_seq,'reviewed_head',null);
  end if;
  if v_pass_seq is not null then
    return v_gate||jsonb_build_object('verdict','passed','reviewer_label',v_pass_label,
      'receipt_seq',v_pass_seq,'reviewed_head',null);
  end if;
  if v_cond_seq is not null then
    return v_gate||jsonb_build_object('verdict','conditional_pass','reviewer_label',v_cond_label,
      'receipt_seq',v_cond_seq,'reviewed_head',null);
  end if;

  select y.receipt_seq,whimwren_private.work_review_reviewer_label_v1(y.reviewer_binding_id),
      left(y.head_sha,7)
    into v_stale_seq,v_stale_label,v_stale_head
    from whimwren_private.work_review_receipts_v1 y
    where y.user_id=p_user and y.repository=v_repo and y.pr_number=p_pr_number
      and y.voided_at is null and y.verdict in ('pass','conditional_pass')
      and (y.head_sha<>p_head_sha or y.base_ref<>p_base_ref)
      and y.reviewer_binding_id<>v_claim.holder_binding_id
      and not exists(select 1 from whimwren_private.work_claim_head_authorizations_v1 a
        where a.user_id=p_user and a.claim_id=p_claim_id and a.revoked_at is null
          and a.binding_id=y.reviewer_binding_id)
    order by y.receipt_seq desc limit 1;
  if v_stale_seq is not null then
    return v_gate||jsonb_build_object('verdict','stale','reviewer_label',v_stale_label,
      'receipt_seq',v_stale_seq,'reviewed_head',v_stale_head);
  end if;
  return v_gate||jsonb_build_object('verdict','required','reviewer_label',null,
    'receipt_seq',null,'reviewed_head',null);
end $$;

-- 3. Submit and read (private cores; the doors resolve the Binding) ----------------------------

-- Shape errors raise invalid_input (22023); every refusal of a well-shaped request is
-- answered as {status:'rejected',code}. A replay of the same idempotency key with the same
-- fields returns the original receipt and writes no new row; the same key with different
-- fields is refused, as elsewhere, instead of silently returning a different review.
create function whimwren_private.work_review_submit_v1(
  p_binding public.whimwren_agent_bindings,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_repo text; v_pr integer; v_head text; v_base text; v_verdict text;
  v_findings text; v_checked text[]; v_key text; v_pr_ref text;
  v_task uuid; v_claim whimwren_private.work_claims_v1%rowtype;
  v_live integer; v_authorized integer; v_row whimwren_private.work_review_receipts_v1%rowtype;
begin
  if jsonb_typeof(p_input) is distinct from 'object'
      or p_input-array['repository','pr_number','head_sha','base_ref','verdict',
        'findings_summary','checked','idempotency_key']<>'{}'::jsonb
      or jsonb_typeof(p_input->'repository') is distinct from 'string'
      or lower(coalesce(p_input->>'repository','')) !~ '^[a-z0-9_.-]{1,100}/[a-z0-9_.-]{1,100}$'
      or jsonb_typeof(p_input->'pr_number') is distinct from 'number'
      or coalesce(p_input->>'pr_number','') !~ '^[1-9][0-9]{0,8}$'
      or jsonb_typeof(p_input->'head_sha') is distinct from 'string'
      or lower(coalesce(p_input->>'head_sha','')) !~ '^[0-9a-f]{40}$'
      or jsonb_typeof(p_input->'base_ref') is distinct from 'string'
      or coalesce(char_length(p_input->>'base_ref'),0) not between 1 and 200
      or p_input->>'base_ref' ~ '[[:space:]]'
      or coalesce(p_input->>'verdict','') not in ('pass','conditional_pass','fail')
      or jsonb_typeof(p_input->'findings_summary') is distinct from 'string'
      or coalesce(char_length(p_input->>'findings_summary'),0) not between 200 and 20000
      or jsonb_typeof(p_input->'checked') is distinct from 'array'
      or jsonb_array_length(p_input->'checked')>20
      or exists(select 1 from jsonb_array_elements(p_input->'checked') e
        where jsonb_typeof(e) is distinct from 'string'
          or e#>>'{}' !~ '^[a-z][a-z0-9_]{0,63}$')
      or (select count(distinct e) from jsonb_array_elements(p_input->'checked') e)
        <>jsonb_array_length(p_input->'checked')
      or jsonb_typeof(p_input->'idempotency_key') is distinct from 'string'
      or coalesce(char_length(p_input->>'idempotency_key'),0) not between 8 and 160 then
    raise exception 'invalid_input' using errcode='22023';
  end if;
  v_repo:=lower(p_input->>'repository');
  v_pr:=(p_input->>'pr_number')::integer;
  v_head:=lower(p_input->>'head_sha');
  v_base:=p_input->>'base_ref';
  v_verdict:=p_input->>'verdict';
  v_findings:=p_input->>'findings_summary';
  v_key:=p_input->>'idempotency_key';
  v_pr_ref:=v_repo||'#'||v_pr::text;
  select coalesce(array_agg(s order by s collate "C"),'{}'::text[]) into v_checked
    from jsonb_array_elements_text(p_input->'checked') s;

  perform whimwren_private.work_claim_lock(p_binding.user_id);

  select * into v_row from whimwren_private.work_review_receipts_v1 y
    where y.user_id=p_binding.user_id and y.reviewer_binding_id=p_binding.id
      and y.idempotency_key=v_key;
  if found then
    if v_row.repository<>v_repo or v_row.pr_number<>v_pr or v_row.head_sha<>v_head
        or v_row.base_ref<>v_base or v_row.verdict<>v_verdict
        or v_row.findings_summary<>v_findings or v_row.checked<>v_checked then
      return jsonb_build_object('status','rejected','code','review_idempotency_conflict');
    end if;
    return jsonb_build_object('status','submitted','replayed',true,'receipt',
      jsonb_build_object('receipt_seq',v_row.receipt_seq,'claim_id',v_row.claim_id,
        'verdict',v_row.verdict,'repository',v_row.repository,'pr_number',v_row.pr_number,
        'head_sha',v_row.head_sha,'base_ref',v_row.base_ref,
        'reviewer_label',whimwren_private.work_review_reviewer_label_v1(v_row.reviewer_binding_id),
        'created_at',v_row.created_at,'voided_at',v_row.voided_at));
  end if;

  select t.task_id into v_task from whimwren_private.work_claim_pr_task_bindings_v1 t
    where t.user_id=p_binding.user_id and t.repo_id=v_repo and t.pr_number=v_pr;
  if v_task is null then
    return jsonb_build_object('status','rejected','code','review_no_claim');
  end if;
  select count(*) into v_live
    from whimwren_private.work_claim_pr_current_v1(p_binding.user_id,v_task);
  if v_live=0 then
    return jsonb_build_object('status','rejected','code','review_no_claim');
  elsif v_live=1 then
    select * into v_claim
      from whimwren_private.work_claim_pr_current_v1(p_binding.user_id,v_task);
  else
    -- Several live copies: only an unrevoked authorization of this exact head for this PR
    -- may say which claim the review belongs to.
    select count(distinct c.claim_id) into v_authorized
      from whimwren_private.work_claim_pr_current_v1(p_binding.user_id,v_task) c
      join whimwren_private.work_claim_head_authorizations_v1 a
        on a.user_id=p_binding.user_id and a.claim_id=c.claim_id and a.revoked_at is null
        and a.repository=v_repo and a.head_sha=v_head and lower(a.pr_ref)=v_pr_ref;
    if v_authorized<>1 then
      return jsonb_build_object('status','rejected','code','review_claim_ambiguous');
    end if;
    select c.* into v_claim
      from whimwren_private.work_claim_pr_current_v1(p_binding.user_id,v_task) c
      where exists(select 1 from whimwren_private.work_claim_head_authorizations_v1 a
        where a.user_id=p_binding.user_id and a.claim_id=c.claim_id and a.revoked_at is null
          and a.repository=v_repo and a.head_sha=v_head and lower(a.pr_ref)=v_pr_ref);
  end if;

  if not exists(select 1 from whimwren_private.work_claim_head_authorizations_v1 a
      where a.user_id=p_binding.user_id and a.claim_id=v_claim.claim_id and a.revoked_at is null
        and a.repository=v_repo and a.head_sha=v_head and lower(a.pr_ref)=v_pr_ref) then
    return jsonb_build_object('status','rejected','code','review_head_not_authorized');
  end if;
  if p_binding.id=v_claim.holder_binding_id
      or exists(select 1 from whimwren_private.work_claim_head_authorizations_v1 a
        where a.user_id=p_binding.user_id and a.claim_id=v_claim.claim_id and a.revoked_at is null
          and a.binding_id=p_binding.id) then
    return jsonb_build_object('status','rejected','code','review_same_binding');
  end if;
  if v_verdict in ('pass','conditional_pass')
      and not (v_checked @> array['diff_read','completion_criteria','tests_evidence']) then
    return jsonb_build_object('status','rejected','code','review_checked_incomplete');
  end if;

  insert into whimwren_private.work_review_receipts_v1(
      user_id,claim_id,task_id,repository,pr_number,head_sha,base_ref,reviewer_binding_id,
      verdict,findings_summary,checked,idempotency_key)
    values(p_binding.user_id,v_claim.claim_id,v_task,v_repo,v_pr,v_head,v_base,p_binding.id,
      v_verdict,v_findings,v_checked,v_key)
    returning * into v_row;
  return jsonb_build_object('status','submitted','replayed',false,'receipt',
    jsonb_build_object('receipt_seq',v_row.receipt_seq,'claim_id',v_row.claim_id,
      'verdict',v_row.verdict,'repository',v_row.repository,'pr_number',v_row.pr_number,
      'head_sha',v_row.head_sha,'base_ref',v_row.base_ref,
      'reviewer_label',whimwren_private.work_review_reviewer_label_v1(v_row.reviewer_binding_id),
      'created_at',v_row.created_at,'voided_at',v_row.voided_at));
end $$;

-- Full text (findings) for the claim holder Binding and the reviewer of that receipt;
-- a summary without findings for every other Binding of the account. The Owner's own
-- reading goes through the native surface, not a Binding token.
create function whimwren_private.work_review_read_v1(
  p_binding public.whimwren_agent_bindings,p_input jsonb)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare v_repo text; v_pr integer; v_receipts jsonb;
begin
  if jsonb_typeof(p_input) is distinct from 'object'
      or p_input-array['repository','pr_number']<>'{}'::jsonb
      or jsonb_typeof(p_input->'repository') is distinct from 'string'
      or lower(coalesce(p_input->>'repository','')) !~ '^[a-z0-9_.-]{1,100}/[a-z0-9_.-]{1,100}$'
      or jsonb_typeof(p_input->'pr_number') is distinct from 'number'
      or coalesce(p_input->>'pr_number','') !~ '^[1-9][0-9]{0,8}$' then
    raise exception 'invalid_input' using errcode='22023';
  end if;
  v_repo:=lower(p_input->>'repository');
  v_pr:=(p_input->>'pr_number')::integer;
  select coalesce(jsonb_agg(
      jsonb_build_object('receipt_seq',y.receipt_seq,'claim_id',y.claim_id,'task_id',y.task_id,
        'repository',y.repository,'pr_number',y.pr_number,'head_sha',y.head_sha,
        'base_ref',y.base_ref,'verdict',y.verdict,'checked',to_jsonb(y.checked),
        'reviewer_label',whimwren_private.work_review_reviewer_label_v1(y.reviewer_binding_id),
        'voided_at',y.voided_at,'void_reason',y.void_reason,'created_at',y.created_at)
      ||case when p_binding.id=y.reviewer_binding_id or exists(
          select 1 from whimwren_private.work_claims_v1 c
          where c.user_id=p_binding.user_id and c.claim_id=y.claim_id
            and c.holder_binding_id=p_binding.id)
        then jsonb_build_object('findings_summary',y.findings_summary) else '{}'::jsonb end
      order by y.receipt_seq),'[]'::jsonb)
    into v_receipts
    from whimwren_private.work_review_receipts_v1 y
    where y.user_id=p_binding.user_id and y.repository=v_repo and y.pr_number=v_pr;
  return jsonb_build_object('status','ok','repository',v_repo,'pr_number',v_pr,
    'receipts',v_receipts);
end $$;

revoke all on function
  whimwren_private.independent_review_gate_view_v1(uuid),
  whimwren_private.work_review_reviewer_label_v1(uuid),
  whimwren_private.work_review_status_v1(uuid,uuid,text,integer,text,text),
  whimwren_private.work_review_submit_v1(public.whimwren_agent_bindings,jsonb),
  whimwren_private.work_review_read_v1(public.whimwren_agent_bindings,jsonb)
  from public,anon,authenticated,service_role,clued_worker_gateway;
do $gateway_acl$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='whimwren_worker_gateway') then
    revoke all on function
      whimwren_private.independent_review_gate_view_v1(uuid),
      whimwren_private.work_review_reviewer_label_v1(uuid),
      whimwren_private.work_review_status_v1(uuid,uuid,text,integer,text,text),
      whimwren_private.work_review_submit_v1(public.whimwren_agent_bindings,jsonb),
      whimwren_private.work_review_read_v1(public.whimwren_agent_bindings,jsonb)
      from whimwren_worker_gateway;
  end if;
end $gateway_acl$;

-- 4. Doors --------------------------------------------------------------------------------------

create function public.whimwren_work_review_submit_v1(p_token_hash text,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare b public.whimwren_agent_bindings%rowtype;
begin
  b:=whimwren_private.resolve_binding(p_token_hash,'context:write','global');
  return whimwren_private.work_review_submit_v1(b,p_input);
end $$;

create function public.whimwren_work_review_read_v1(p_token_hash text,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare b public.whimwren_agent_bindings%rowtype;
begin
  b:=whimwren_private.resolve_binding(p_token_hash,'context:read','global');
  return whimwren_private.work_review_read_v1(b,p_input);
end $$;

revoke all on function public.whimwren_work_review_submit_v1(text,jsonb),
  public.whimwren_work_review_read_v1(text,jsonb)
  from public,anon,authenticated,service_role;
grant execute on function public.whimwren_work_review_submit_v1(text,jsonb),
  public.whimwren_work_review_read_v1(text,jsonb) to clued_worker_gateway;
do $grant$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='whimwren_worker_gateway') then
    grant execute on function public.whimwren_work_review_submit_v1(text,jsonb),
      public.whimwren_work_review_read_v1(text,jsonb) to whimwren_worker_gateway; end if;
end $grant$;

do $patch$
declare v_def text;
  v_anchor text:=$a$    else raise exception 'unknown_oauth_tool' using errcode='22023';$a$;
  v_count integer;
begin
  v_def:=replace(pg_catalog.pg_get_functiondef('public.whimwren_oauth_call(text,jsonb)'::regprocedure),E'\r\n',E'\n');
  v_count:=(length(v_def)-length(replace(v_def,v_anchor,'')))/length(v_anchor);
  if v_count<>1 then raise exception 'work_review_patch_anchor (%)',v_count; end if;
  execute replace(v_def,v_anchor,$r$    when 'whimwren_work_review_submit' then return public.whimwren_work_review_submit_v1(v_binding.token_hash,v_input);
    when 'whimwren_work_review_read' then return public.whimwren_work_review_read_v1(v_binding.token_hash,v_input);
$r$||v_anchor);
end $patch$;

-- 5. Owner native functions ---------------------------------------------------------------------

-- VOLATILE: the direct-account principal check takes a row lock (as the section-8 setting).
create function public.whimwren_independent_review_gate_v1(p_input jsonb) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare v_owner uuid:=whimwren_private.authorization_owner_v12();
begin
  if jsonb_typeof(p_input) is distinct from 'object'
      or exists(select 1 from jsonb_object_keys(p_input)) then
    raise exception 'independent_review_gate_input_invalid' using errcode='22023'; end if;
  return jsonb_build_object('status','ok')
    ||whimwren_private.independent_review_gate_view_v1(v_owner);
end $$;

create function public.whimwren_independent_review_gate_set_v1(p_input jsonb) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare v_owner uuid:=whimwren_private.authorization_owner_v12();
  v_session text:=whimwren_private.native_session_id_v1();
  v_current jsonb; v_mode text; v_base bigint; v_version bigint; v_receipt uuid;
  v_now timestamptz:=pg_catalog.clock_timestamp();
begin
  if jsonb_typeof(p_input) is distinct from 'object'
      or exists(select 1 from jsonb_object_keys(p_input) k where k not in ('mode','base_version'))
      or coalesce(p_input->>'mode','') not in ('off','warn','enforce')
      or jsonb_typeof(p_input->'base_version') is distinct from 'number'
      or coalesce(p_input->>'base_version','') !~ '^[0-9]{1,18}$' then
    raise exception 'independent_review_gate_input_invalid' using errcode='22023'; end if;
  if v_session is null then
    raise exception 'independent_review_gate_session_required' using errcode='42501'; end if;
  v_mode:=p_input->>'mode';
  v_base:=(p_input->>'base_version')::bigint;

  perform whimwren_private.currentness_user_lock(v_owner);
  v_current:=whimwren_private.independent_review_gate_view_v1(v_owner);
  v_version:=(v_current->>'version')::bigint;
  if v_version<>v_base then
    return jsonb_build_object('status','rejected',
      'error_code','independent_review_gate_version_conflict',
      'authoritative',false,'current',v_current);
  end if;
  if v_current->>'gate'=v_mode then
    return jsonb_build_object('status','committed','changed',false)||v_current;
  end if;
  v_version:=v_version+1;
  insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
  values(v_owner,null,'global','independent_review_gate_set','independent_review_gate',v_owner::text,v_version,
    jsonb_build_object('receipt_kind','INDEPENDENT_REVIEW_GATE_SET','mode',v_mode,
      'previous_mode',v_current->>'gate','base_version',v_base,'session_id',v_session,
      'principal','native_account_session'))
  returning id into v_receipt;
  insert into whimwren_private.independent_review_gate_settings_v1(user_id,mode,version,updated_at,receipt_id)
  values(v_owner,v_mode,v_version,v_now,v_receipt)
  on conflict (user_id) do update set mode=excluded.mode,version=excluded.version,
    updated_at=excluded.updated_at,receipt_id=excluded.receipt_id;
  return jsonb_build_object('status','committed','changed',true)
    ||whimwren_private.independent_review_gate_view_v1(v_owner);
end $$;

-- Voiding one receipt is an Owner action; agents cannot. It is the only exit when a fail
-- sticks and its reviewer is gone, and it leaves an audit receipt naming the reason.
create function public.whimwren_work_review_void_v1(p_input jsonb) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare v_owner uuid:=whimwren_private.authorization_owner_v12();
  v_session text:=whimwren_private.native_session_id_v1();
  v_seq bigint; v_reason text; v_row whimwren_private.work_review_receipts_v1%rowtype;
  v_receipt uuid; v_now timestamptz:=pg_catalog.clock_timestamp();
begin
  if jsonb_typeof(p_input) is distinct from 'object'
      or exists(select 1 from jsonb_object_keys(p_input) k where k not in ('receipt_seq','reason'))
      or jsonb_typeof(p_input->'receipt_seq') is distinct from 'number'
      or coalesce(p_input->>'receipt_seq','') !~ '^[1-9][0-9]{0,17}$'
      or jsonb_typeof(p_input->'reason') is distinct from 'string'
      or coalesce(char_length(btrim(p_input->>'reason')),0) not between 1 and 500 then
    raise exception 'work_review_void_input_invalid' using errcode='22023'; end if;
  if v_session is null then
    raise exception 'work_review_void_session_required' using errcode='42501'; end if;
  v_seq:=(p_input->>'receipt_seq')::bigint;
  v_reason:=btrim(p_input->>'reason');

  perform whimwren_private.currentness_user_lock(v_owner);
  select * into v_row from whimwren_private.work_review_receipts_v1 y
    where y.user_id=v_owner and y.receipt_seq=v_seq for update;
  if not found then
    return jsonb_build_object('status','rejected','error_code','work_review_receipt_not_found');
  end if;
  if v_row.voided_at is not null then
    return jsonb_build_object('status','committed','changed',false,'receipt_seq',v_row.receipt_seq,
      'voided_at',v_row.voided_at,'void_reason',v_row.void_reason);
  end if;
  update whimwren_private.work_review_receipts_v1
    set voided_at=v_now,void_reason=v_reason where receipt_seq=v_seq returning * into v_row;
  insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,metadata)
  values(v_owner,null,'global','work_review_void','work_review_receipt',v_seq::text,
    jsonb_build_object('receipt_kind','WORK_REVIEW_RECEIPT_VOIDED','receipt_seq',v_seq,
      'repository',v_row.repository,'pr_number',v_row.pr_number,'head_sha',v_row.head_sha,
      'verdict',v_row.verdict,'reason',v_reason,'session_id',v_session,
      'principal','native_account_session'))
  returning id into v_receipt;
  return jsonb_build_object('status','committed','changed',true,'receipt_seq',v_row.receipt_seq,
    'voided_at',v_row.voided_at,'void_reason',v_row.void_reason,'audit_receipt_id',v_receipt);
end $$;

revoke all on function public.whimwren_independent_review_gate_v1(jsonb),
  public.whimwren_independent_review_gate_set_v1(jsonb),
  public.whimwren_work_review_void_v1(jsonb)
  from public,anon,authenticated,service_role,clued_worker_gateway;
do $gateway_acl$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='whimwren_worker_gateway') then
    revoke all on function public.whimwren_independent_review_gate_v1(jsonb),
      public.whimwren_independent_review_gate_set_v1(jsonb),
      public.whimwren_work_review_void_v1(jsonb) from whimwren_worker_gateway;
  end if;
end $gateway_acl$;
grant execute on function public.whimwren_independent_review_gate_v1(jsonb),
  public.whimwren_independent_review_gate_set_v1(jsonb),
  public.whimwren_work_review_void_v1(jsonb) to authenticated;

-- 6. Grant actions: size exception and review waiver --------------------------------------------

insert into whimwren_private.owner_grant_actions(action,doors,title,risk,auto_approvable,owner_why,if_approved,if_ignored) values
  ('repo.pr_size_exception',array['ci-admission'],
   '放行超大 PR：只对范围里这个仓库的这一个 exact head 生效，head 一变就失效；系统自动批准并留痕，不代表代码已通过独立审核',
   'high',true,
   '这个 PR 超过尺寸上限，正常准入会拒绝；例外只绑 exact head，自动批的前提是请求来自已连接的 agent 且范围写明仓库与 head，批准与使用都留审计记录',
   '准入只对这个 exact head 放行尺寸这一项；protected、独立审核等其他门照常判定，head 变化后必须重新请求',
   '不放行，PR 继续因尺寸超限被准入拒绝；可拆小 PR 后重新走准入，或对新 head 重新请求例外'),
  ('repo.independent_review_waiver',array['ci-admission'],
   '豁免独立审核：只对范围里这个仓库的这一个 exact head 生效，head 一变就失效；系统自动批准并留痕，豁免不等于审核通过',
   'high',true,
   '这个 PR 没有另一条连接对 exact head 的独立审核回执；自动批的前提是请求来自已连接的 agent 且范围写明仓库与 head，批准与使用都留审计记录',
   '准入只对这个 exact head 豁免独立审核这一项并标记 waived，不冒充审核通过；其他门照常判定，head 变化后必须重新请求',
   '不豁免，PR 继续等独立审核回执；请另一条连接审核 exact head 并提交回执后重跑准入');

create function whimwren_private.repo_head_resource_ok_v1(p_resource text) returns boolean
language sql immutable set search_path='' as $$
  select p_resource is not null and p_resource ~
    '^repo:[a-z0-9_.-]{1,100}/[a-z0-9_.-]{1,100}/[0-9a-f]{40}$'
$$;
revoke all on function whimwren_private.repo_head_resource_ok_v1(text)
  from public,anon,authenticated,service_role,clued_worker_gateway;

alter table whimwren_private.owner_requests_v1
  add constraint owner_requests_v1_repo_head_exception_check
  check (action not in ('repo.pr_size_exception','repo.independent_review_waiver')
    or (cardinality(resources)=1 and whimwren_private.repo_head_resource_ok_v1(resources[1])));
alter table whimwren_private.owner_grants_v1
  add constraint owner_grants_v1_repo_head_exception_check
  check (action not in ('repo.pr_size_exception','repo.independent_review_waiver')
    or (cardinality(resources)=1 and whimwren_private.repo_head_resource_ok_v1(resources[1])
      and max_uses is not distinct from 1 and grantee_binding_id is not null
      and request_id is not null and expires_at<=granted_at+interval '24 hours'));

-- The six lists that keep door-only actions exact, once, to the requester and unbundled
-- (the script.identity template, anchors as the functions read today). Each anchor must
-- occur exactly once, or the migration stops instead of guessing.
create function pg_temp.review_gate_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
declare body text:=replace(pg_catalog.pg_get_functiondef(sig::regprocedure),E'\r\n',E'\n');
  a text:=replace(anchor,E'\r\n',E'\n'); b text:=replace(replacement,E'\r\n',E'\n');
begin
  if length(body)-length(replace(body,a,''))<>length(a) then
    raise exception 'independent_review_gate_patch_anchor_mismatch: % / %',sig,left(a,80); end if;
  execute replace(body,a,b);
end $$;

select pg_temp.review_gate_patch('public.whimwren_owner_request_v1(text,jsonb)',
  $a$if p_input->>'action' in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity') then$a$,
  $r$if p_input->>'action' in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity','repo.pr_size_exception','repo.independent_review_waiver') then$r$);
select pg_temp.review_gate_patch('public.whimwren_owner_request_bundle_v1(text,jsonb)',
  $a$or x->>'action' in ('connection.permission','repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity','project.merge'))$a$,
  $r$or x->>'action' in ('connection.permission','repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity','project.merge','repo.pr_size_exception','repo.independent_review_waiver'))$r$);
select pg_temp.review_gate_patch('public.whimwren_owner_request_view_v1(jsonb)',
  $a$case when v_req.action in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity','project.merge') then$a$,
  $r$case when v_req.action in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity','project.merge','repo.pr_size_exception','repo.independent_review_waiver') then$r$);
select pg_temp.review_gate_patch('public.whimwren_owner_grant_confirmation_issue_v1(jsonb)',
  $a$if v_req.action in ('connection.permission','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity','project.merge')$a$,
  $r$if v_req.action in ('connection.permission','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity','project.merge','repo.pr_size_exception','repo.independent_review_waiver')$r$);
select pg_temp.review_gate_patch('public.whimwren_owner_grant_confirmation_issue_v1(jsonb)',
  $a$or (v_req.action in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity','project.merge')$a$,
  $r$or (v_req.action in ('repo.protected_change','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity','project.merge','repo.pr_size_exception','repo.independent_review_waiver')$r$);
select pg_temp.review_gate_patch('public.whimwren_owner_grant_confirmation_issue_v1(jsonb)',
  $a$if p_input->>'action' in ('connection.permission','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity','project.merge') then$a$,
  $r$if p_input->>'action' in ('connection.permission','ci.resident_upgrade','ci.connection_renew','fleet.accept','ci.hosted_identity','script.identity','project.merge','repo.pr_size_exception','repo.independent_review_waiver') then$r$);

-- 7. Verify wrapper -------------------------------------------------------------------------------

-- Copy the current verify aside unchanged, then wrap it: a default-action answer carrying a
-- verdict gains independent_review; every other action is passed through as it was. The
-- public function's ACL survives create-or-replace; the private copy is revoked from all.
do $copy_verify$
declare body text; v_anchor text:='FUNCTION public.whimwren_work_verify_v1(';
begin
  body:=pg_catalog.pg_get_functiondef('public.whimwren_work_verify_v1(text,jsonb)'::regprocedure);
  if (length(body)-length(replace(body,v_anchor,'')))/length(v_anchor)<>1 then
    raise exception 'independent_review_gate_verify_copy_anchor'; end if;
  execute replace(body,v_anchor,
    'FUNCTION whimwren_private.work_claim_verify_before_review_gate_v1(');
end $copy_verify$;

create or replace function public.whimwren_work_verify_v1(p_token_hash text,p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_result jsonb; v_claim uuid; v_user uuid; v_repo text; v_pr integer;
begin
  if coalesce(p_input->>'action','')<>'' then
    return whimwren_private.work_claim_verify_before_review_gate_v1(p_token_hash,p_input);
  end if;
  v_result:=whimwren_private.work_claim_verify_before_review_gate_v1(p_token_hash,p_input);
  if jsonb_typeof(v_result) is distinct from 'object' or not (v_result ? 'verdict') then
    return v_result;
  end if;
  -- Fields may be missing (for example a gate-findings payload with no head or PR ref):
  -- the status then answers unverifiable instead of the wrapper failing the verify.
  if coalesce(p_input->>'claim_id','') ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
    v_claim:=(p_input->>'claim_id')::uuid;
    select c.user_id into v_user from whimwren_private.work_claims_v1 c where c.claim_id=v_claim;
  end if;
  if lower(coalesce(p_input->>'pr_ref',''))
      ~ '^[a-z0-9_.-]{1,100}/[a-z0-9_.-]{1,100}#[1-9][0-9]{0,8}$' then
    v_repo:=split_part(lower(p_input->>'pr_ref'),'#',1);
    v_pr:=split_part(lower(p_input->>'pr_ref'),'#',2)::integer;
  end if;
  return v_result||jsonb_build_object('independent_review',
    whimwren_private.work_review_status_v1(v_user,v_claim,v_repo,v_pr,
      lower(p_input->>'head_sha'),p_input->>'target_branch'));
end $$;

revoke all on function whimwren_private.work_claim_verify_before_review_gate_v1(text,jsonb)
  from public,anon,authenticated,service_role,clued_worker_gateway;
do $gateway_acl$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='whimwren_worker_gateway') then
    revoke all on function whimwren_private.work_claim_verify_before_review_gate_v1(text,jsonb)
      from whimwren_worker_gateway;
  end if;
end $gateway_acl$;

notify pgrst,'reload schema';
