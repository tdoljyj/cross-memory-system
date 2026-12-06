-- clued-release: breaking 代号函数 fleet_package_generation_v1 返回类型 integer→numeric（时间戳代号超 integer 范围）：调它的只有库内函数，函数体运行期解析，按数值比较或转 text，返回 numeric 后结果不变，排序语义要改的已在本迁移重建；Worker 与任何 API 角色都不调（对 API 角色全部 revoke）
-- 通用节点包代号改为北京时间戳到秒（任务 d8cca54f PR-2，PLAN-fleet-generation-timestamp-20261205 §2.5、§2.6）。
-- 包名语法与节点侧 selfcheck.mjs 的 PACKAGE_VERSION_BODY 一字不差：g + 六位旧号（g000000 除外），或 g + 年（不限位数）+ 月日时分秒。
-- 代号读成 numeric（不溢出、不截断），一律按数值比较，不按文本。只改函数与两条 check，不搬数据；g000001..g999999 读法不变。

drop function clued_private.fleet_package_generation_v1(text);
create function clued_private.fleet_package_generation_v1(p_version text)
returns numeric language sql immutable set search_path='' as $$
  select case when p_version ~ '^g(?:(?!000000)[0-9]{6}|[1-9][0-9]*(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])(?:[01][0-9]|2[0-3])[0-5][0-9][0-5][0-9])$'
    then substr(p_version,2)::numeric else 0 end
$$;

-- 由数值拼包名的唯一一处：不足 10^6 补零到六位，其余原样；拼出后再按语法核，不是包名即 null。
create function clued_private.fleet_package_version_v1(p_generation numeric)
returns text language sql immutable set search_path='' as $$
  select case when v ~ '^g(?:(?!000000)[0-9]{6}|[1-9][0-9]*(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])(?:[01][0-9]|2[0-3])[0-5][0-9][0-5][0-9])$'
    then v end
  from (select case when p_generation is null or p_generation<=0 or p_generation<>trunc(p_generation) then null
    when p_generation<1000000 then 'g'||lpad(trunc(p_generation)::text,6,'0') else 'g'||trunc(p_generation)::text end) x(v)
$$;

revoke all on function clued_private.fleet_package_generation_v1(text),
  clued_private.fleet_package_version_v1(numeric)
  from public,anon,authenticated,service_role,clued_worker_gateway;

-- 接受门：版本名不再限 89 字符，形状仍是 ^[A-Za-z0-9][A-Za-z0-9._+-]*$。签名不变，check 约束照用此函数。
create or replace function clued_private.fleet_accept_resource_ok_v1(p_resource text) returns boolean
language sql immutable set search_path='' as $$
  select p_resource is not null and p_resource ~
    '^fleet-node:[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/[A-Za-z0-9][A-Za-z0-9._+-]*/[0-9a-f]{64}/[0-9a-f]{64}$'
$$;
revoke all on function clued_private.fleet_accept_resource_ok_v1(text) from public,anon,authenticated,service_role,clued_worker_gateway;

do $check$
declare name text;
begin
  select c.conname into strict name from pg_constraint c
    where c.conrelid='clued_private.fleet_accepted_v1'::regclass and c.contype='c'
      and pg_get_constraintdef(c.oid) like '%version%{0,88}%';
  execute format('alter table clued_private.fleet_accepted_v1 drop constraint %I',name);
  execute format($a$alter table clued_private.fleet_accepted_v1 add constraint %I check (version ~ '^[A-Za-z0-9][A-Za-z0-9._+-]*$')$a$,name);
end $check$;

-- 与 20261128080000 同一手法：签名、权限和其余判定都不动；锚点必须恰好出现一次。
create function pg_temp.fleet_patch(sig regprocedure,anchor text,replacement text) returns void
language plpgsql set search_path='' as $$
declare body text:=pg_get_functiondef(sig);
begin
  if length(body)-length(replace(body,anchor,''))<>length(anchor) then
    raise exception 'fleet_generation_patch_anchor_mismatch: % (%)',sig,left(anchor,96); end if;
  execute replace(body,anchor,replacement);
end $$;

-- 心跳证据的 packageGeneration：null；或小于 10^15 的数字；或不小于 10^15 的规范十进制串（每个值只有一种形态）。
select pg_temp.fleet_patch('clued_private.fleet_delivery_evidence_ok_v1(jsonb)',
  $a$e->>field !~ '^[1-9][0-9]{0,14}$') then return false; end if;$a$,
  $r$e->>field !~ '^[1-9][0-9]{0,14}$')
      and (field<>'packageGeneration' or jsonb_typeof(e->field) is distinct from 'string' or e->>field !~ '^[1-9][0-9]{15,}$')
      then return false; end if;$r$);

-- 证据里的代号拼回包名只走 fleet_package_version_v1，不截断。
select pg_temp.fleet_patch('clued_private.fleet_node_package_at_v1(uuid,uuid,uuid)',
  $a$l.generation ~ '^[0-9]{1,6}$' then 'g'||lpad(l.generation,6,'0')$a$,
  $r$l.generation ~ '^[1-9][0-9]*$' then clued_private.fleet_package_version_v1(l.generation::numeric)$r$);

-- 上一封存包按代号数值取，不按文本（g000037 与 g20261205000900、g99991231235959 与 g100000101000000 混排）。
select pg_temp.fleet_patch('clued_private.fleet_previous_interface_record_v1(jsonb)',
  'order by version desc limit 1;',
  'order by clued_private.fleet_package_generation_v1(version) desc limit 1;');
select pg_temp.fleet_patch('clued_private.fleet_require_previous_interface_v1(jsonb,clued_private.fleet_accepted_v1)',
  'order by version desc limit 1;',
  'order by clued_private.fleet_package_generation_v1(version) desc limit 1;');

-- 合并队列节点视图的 node.generation：数字（同 uint），或不小于 10^15 的规范十进制串；其他 uint 字段不变。
select pg_temp.fleet_patch('clued_private.ci_node_queue_view_valid_v1(jsonb)',
  '"generation":"uint"', '"generation":"package"');
select pg_temp.fleet_patch('clued_private.ci_node_queue_view_valid_v1(jsonb)',
  $a$when 'uint' then value_type='number' and field.value::text ~ '^(0|[1-9][0-9]*)$'$a$,
  $r$when 'uint' then value_type='number' and field.value::text ~ '^(0|[1-9][0-9]*)$'
        when 'package' then (value_type='number' and field.value::text ~ '^(0|[1-9][0-9]*)$')
          or (value_type='string' and (field.value#>>'{}') ~ '^[1-9][0-9]{15,}$')$r$);

-- 合并排队页的节点代号（20261205010000 的 ci_train_fleet_v1）：与心跳证据同一形态，小于 10^15 是数字，不小于 10^15 是规范十进制串，
-- 浏览器拿到的值不丢精度（页面按 fleet_package_version_v1 同一规则拼回包名）。
select pg_temp.fleet_patch('clued_private.ci_train_fleet_v1(uuid,uuid)',
  $a$'generation',f.generation,$a$,
  $r$'generation',case when f.generation>=1e15 then to_jsonb(f.generation::text) else to_jsonb(f.generation) end,$r$);
