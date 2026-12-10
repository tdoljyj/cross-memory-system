-- 庚′尾段：托管执行者（列车一拍）把 S 上必需检查留下的不稳记录交给服务端记账。
-- 入口沿用 clued_work_verify_v1，两个 action：ci_flaky_pending 问哪些运行尝试还没记，ci_flaky_record 原样转给
-- ci_flaky_record_v1。判定次序照 ci_train_executor_command_v1：体积 → 形状 → 连接 → 托管连接；
-- 不看列车路由（记账不依赖路由已配置）。

create function pg_temp.flaky_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor) then
    raise exception 'ci_flaky_executor_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  execute replace(body,anchor,replacement);
end $$;

create function clued_private.ci_flaky_executor_v1(p_token_hash text,p_input jsonb) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare b public.clued_agent_bindings; op text:=p_input->>'action';
begin
  perform clued_private.intake_payload_cap_v1(p_input);
  if jsonb_typeof(p_input) is distinct from 'object'
    or (p_input ? 'scope' and coalesce(p_input->>'scope','') !~ '^(global|project:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$')
    or (op='ci_flaky_pending' and (p_input-array['action','scope','sources']<>'{}'::jsonb
      or jsonb_typeof(p_input->'sources') is distinct from 'array'
      or exists(select 1 from jsonb_array_elements(p_input->'sources') s(v) where jsonb_typeof(s.v) is distinct from 'string')))
    or (op='ci_flaky_record' and p_input-array['action','scope','source','at','events']<>'{}'::jsonb)
    or op is null or op not in ('ci_flaky_pending','ci_flaky_record')
    then raise exception 'ci_flaky_executor_input_invalid' using errcode='22023'; end if;
  b:=clued_private.resolve_binding(p_token_hash,'context:read',coalesce(p_input->>'scope','global'));
  if not clued_private.ci_train_executor_binding_v1(b.user_id,b.id) then
    return jsonb_build_object('status','rejected','error_code','admission_binding_required','reason','admission_binding_required'); end if;
  if op='ci_flaky_pending' then
    return jsonb_build_object('status','ok','pending',coalesce((select jsonb_agg(s.v order by s.n)
      from jsonb_array_elements_text(p_input->'sources') with ordinality s(v,n)
      where not exists(select 1 from clued_private.ci_flaky_runs_v1 r where r.source=s.v)),'[]'::jsonb));
  end if;
  return clued_private.ci_flaky_record_v1(jsonb_build_object('source',p_input->'source','at',p_input->'at','events',p_input->'events'));
end $$;

select pg_temp.flaky_patch('public.clued_work_verify_v1(text,jsonb)',
$a$  if p_input->>'action'='hosted_train_command' then return clued_private.ci_train_executor_command_v1(p_token_hash,p_input); end if;$a$,
$r$  if p_input->>'action'='ci_flaky_pending' then return clued_private.ci_flaky_executor_v1(p_token_hash,p_input); end if;
  if p_input->>'action'='ci_flaky_record' then return clued_private.ci_flaky_executor_v1(p_token_hash,p_input); end if;
  if p_input->>'action'='hosted_train_command' then return clued_private.ci_train_executor_command_v1(p_token_hash,p_input); end if;$r$);

revoke all on function clued_private.ci_flaky_executor_v1(text,jsonb)
  from public,anon,authenticated,service_role,clued_worker_gateway;

notify pgrst,'reload schema';
