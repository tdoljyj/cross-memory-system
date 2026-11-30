-- 定向测试准入（PLAN-targeted-balanced-allocation-20261130 §12.1，Decision d4d78dc5；框架 V7 的第二类准入）。
-- 仓库私有时，空闲的节点 runner 可以跑定向测试快照。谁能申请只从节点登记读：
-- 申请的连接有效、它在本项目登记的节点已批准、没被吊销也没退役。不要求在班（摘牌、排空、
-- 待升级只说明它此刻不接必需检查）。这里没有任何节点名：以后登记的节点批准后即适用。
-- 签发只记一行（节点、提交号、时间）并返回准入号；不建认领、不进列车队列、不碰 main。
-- 钩子（scripts/runner/clued-runner-job-started.mjs）凭准入号对应的检查放行，可见性由它
-- 直接读 GitHub 再判一次；这里的 visibility 是申请方读到的值，不是私有就不发。
set local lock_timeout = '5s';

create table clued_private.ci_targeted_admissions_v1 (
  admission_id uuid primary key default extensions.gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  project_id uuid not null,
  node_id uuid not null references clued_private.ci_nodes_v1(node_id) on delete cascade,
  binding_id uuid not null,
  binding_generation bigint not null,
  repository_id bigint not null,
  repository_name text not null check (repository_name ~ '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'),
  head_sha text not null check (head_sha ~ '^[0-9a-f]{40}$'),
  issued_at timestamptz not null default clock_timestamp()
);
create index ci_targeted_admissions_head_v1 on clued_private.ci_targeted_admissions_v1(user_id,repository_id,head_sha,issued_at);
alter table clued_private.ci_targeted_admissions_v1 enable row level security;
revoke all on clued_private.ci_targeted_admissions_v1 from public,anon,authenticated,service_role,clued_worker_gateway;

-- 判定与签发。几项不符一次报全，拒发不留行。
create function clued_private.ci_targeted_admission_issue_v1(b public.clued_agent_bindings, p_input jsonb)
returns jsonb language plpgsql volatile set search_path='' as $$
declare
  contract constant text:='clued.ci.targeted-admission/1';
  scope_key text:=p_input->>'scope';
  repo_id bigint:=(p_input->>'repository_id')::bigint;
  repo_name text;
  n clued_private.ci_nodes_v1;
  a clued_private.ci_targeted_admissions_v1;
  reasons text[]:=array[]::text[];
begin
  -- 这条连接在本项目的登记；在用的那一行优先（同一连接至多一行在用）。
  select q.* into n from clued_private.ci_nodes_v1 q
    where q.user_id=b.user_id and q.binding_id=b.id and scope_key='project:'||q.project_id
    order by (q.state in ('retired','revoked')), q.created_at desc, q.node_id limit 1;
  if not found then reasons:=array_append(reasons,'node_not_registered');
  elsif n.state='revoked' or n.revoked_at is not null then reasons:=array_append(reasons,'node_revoked');
  elsif n.state='retired' then reasons:=array_append(reasons,'node_retired');
  elsif n.state not in ('active','draining') then reasons:=array_append(reasons,'node_not_approved');
  end if;
  select r.repository_name into repo_name from clued_private.ci_quota_counters_v1 r
    where r.row_kind='repo_registration' and r.user_id=b.user_id and r.repository_id=repo_id
      and scope_key='project:'||r.project_id and lower(r.repository_name)=lower(p_input->>'repository');
  if not found then reasons:=array_append(reasons,'repository_not_registered'); end if;
  if p_input->>'visibility' is distinct from 'private' then reasons:=array_append(reasons,'repository_not_private'); end if;
  if cardinality(reasons)>0 then
    return jsonb_build_object('status','refused','contract',contract,'reasons',to_jsonb(reasons));
  end if;
  insert into clued_private.ci_targeted_admissions_v1
    (user_id,project_id,node_id,binding_id,binding_generation,repository_id,repository_name,head_sha)
    values (n.user_id,n.project_id,n.node_id,n.binding_id,n.binding_generation,repo_id,repo_name,p_input->>'head_sha')
    returning * into a;
  return jsonb_build_object('status','issued','contract',contract,
    'admission_id',a.admission_id,
    'external_id','independent-ci:targeted-admission:v1:'||a.admission_id,
    'node_id',a.node_id,'repository',a.repository_name,'repository_id',a.repository_id,
    'head_sha',a.head_sha,'ref','refs/heads/clued-test/'||a.head_sha,'issued_at',a.issued_at);
end $$;
revoke all on function clued_private.ci_targeted_admission_issue_v1(public.clued_agent_bindings,jsonb)
  from public,anon,authenticated,service_role,clued_worker_gateway;

-- 节点连接的入口，与 clued_ci_connection_self_v1 同一种调用。连接无效、到期、被撤销由
-- resolve_binding 以 42501 拒绝；形状不对 22023。
create function public.clued_ci_targeted_admission_v1(p_token_hash text, p_input jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  b public.clued_agent_bindings;
  keys constant text[] := array['scope','repository_id','repository','head_sha','visibility'];
begin
  if jsonb_typeof(p_input) is distinct from 'object'
     or p_input - keys <> '{}'::jsonb or not (p_input ?& keys)
     or jsonb_typeof(p_input->'scope') is distinct from 'string'
     or p_input->>'scope' !~ '^project:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
     or jsonb_typeof(p_input->'repository_id') is distinct from 'number'
     or p_input->>'repository_id' !~ '^[1-9][0-9]{0,14}$'
     or jsonb_typeof(p_input->'repository') is distinct from 'string'
     or length(p_input->>'repository') > 200
     or p_input->>'repository' !~ '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'
     or jsonb_typeof(p_input->'head_sha') is distinct from 'string'
     or p_input->>'head_sha' !~ '^[0-9a-f]{40}$'
     or jsonb_typeof(p_input->'visibility') is distinct from 'string'
     or p_input->>'visibility' not in ('private','internal','public') then
    raise exception 'ci_targeted_admission_input_invalid' using errcode = '22023';
  end if;
  b := clued_private.resolve_binding(p_token_hash, 'context:read', p_input->>'scope');
  return clued_private.ci_targeted_admission_issue_v1(b, p_input);
end $$;

revoke all on function public.clued_ci_targeted_admission_v1(text,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.clued_ci_targeted_admission_v1(text,jsonb) to anon;
notify pgrst, 'reload schema';
