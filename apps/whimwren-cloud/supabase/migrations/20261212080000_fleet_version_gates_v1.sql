-- 服务端门槛切到 fleet_version_order_v1（任务 b886f783 PR-A2，PLAN-b886f783-server-switch-20261212 §3、§4）。
-- 20261212060000 起服务端同时收 g 与 v 两类版本串，可是这些函数仍用 fleet_package_generation_v1 做门槛与排序键，v 串在那里读成 0：
--   接受门跳过交付校验（失败开放）；登记快照与封存入口把 v 当非法拒掉；previous-interface 两个函数把 v 过滤掉；
--   fleet_seals_v1 把已封存的 v 排在所有 g 后面，永远当不了 current；fleet_previous_seal_v1 找不到 v 的前任；
--   fleet_node_target_v1 对未封存的 v 不报 pending_seal；通知标题把 v 写成“通用节点包 v2026…”，和页面“版本 v2026…”不一致。
-- 各处门槛一律写成 coalesce(fleet_version_order_v1(x),0)：对任何非 v 输入（含 null），它与 fleet_package_generation_v1(x) 逐值相等
-- （g 的文法一字不差，旧日期 tag、非法串、null 旧函数得 0、新函数得 null 再被 coalesce 成 0），所以 g 串与旧串的行为一处不变；
-- 只有 v 串从 0 变成 14 位北京时间数值（大于任何 g0000NN 与更早的 g 时间戳）。不用裸 null：封存门会从拒绝变成放行。
-- 不把旧函数重定义成 coalesce(order,0)：它是将要删除的名字，且 ci_train_fleet_v1 的旧数字列会给 v 返回时间戳。
-- 做法与 20261212060000 同一手法：pg_get_functiondef 取现行定义，锚点必须恰好出现一次，否则整条迁移失败。签名、权限和其余判定都不动。

create function pg_temp.fleet_gate_patch(sig regprocedure,anchor text,replacement text) returns void
language plpgsql set search_path='' as $$
declare body text:=pg_get_functiondef(sig);
begin
  if length(body)-length(replace(body,anchor,''))<>length(anchor) then
    raise exception 'fleet_version_gates_anchor_mismatch: % (%)',sig,left(anchor,96); end if;
  execute replace(body,anchor,replacement);
end $$;

-- 登记快照、封存入口、接受门：>=25 的门槛。
select pg_temp.fleet_gate_patch('clued_private.fleet_delivery_registry_v1(jsonb)',
  $a$coalesce(clued_private.fleet_package_generation_v1(c->>'version'), 0)<25$a$,
  $r$coalesce(clued_private.fleet_version_order_v1(c->>'version'), 0)<25$r$);
select pg_temp.fleet_gate_patch('clued_private.fleet_delivery_seal_v1(jsonb)',
  $a$clued_private.fleet_package_generation_v1(candidate->>'version')<25$a$,
  $r$coalesce(clued_private.fleet_version_order_v1(candidate->>'version'),0)<25$r$);
select pg_temp.fleet_gate_patch('clued_private.fleet_accept_door_v1(jsonb)',
  $a$if clued_private.fleet_package_generation_v1(v_parts[2])>=25 then$a$,
  $r$if coalesce(clued_private.fleet_version_order_v1(v_parts[2]),0)>=25 then$r$);

-- previous-interface：>=25 的过滤、上一封存的排序、“前任不早于本版本”的判断。两个函数各自恰好一次。
select pg_temp.fleet_gate_patch('clued_private.fleet_previous_interface_record_v1(jsonb)',
  $a$clued_private.fleet_package_generation_v1(version)>=25$a$,
  $r$coalesce(clued_private.fleet_version_order_v1(version),0)>=25$r$);
select pg_temp.fleet_gate_patch('clued_private.fleet_previous_interface_record_v1(jsonb)',
  $a$order by clued_private.fleet_package_generation_v1(version) desc limit 1;$a$,
  $r$order by coalesce(clued_private.fleet_version_order_v1(version),0) desc limit 1;$r$);
select pg_temp.fleet_gate_patch('clued_private.fleet_require_previous_interface_v1(jsonb,clued_private.fleet_accepted_v1)',
  $a$clued_private.fleet_package_generation_v1(version)>=25$a$,
  $r$coalesce(clued_private.fleet_version_order_v1(version),0)>=25$r$);
select pg_temp.fleet_gate_patch('clued_private.fleet_require_previous_interface_v1(jsonb,clued_private.fleet_accepted_v1)',
  $a$order by clued_private.fleet_package_generation_v1(version) desc limit 1;$a$,
  $r$order by coalesce(clued_private.fleet_version_order_v1(version),0) desc limit 1;$r$);
select pg_temp.fleet_gate_patch('clued_private.fleet_require_previous_interface_v1(jsonb,clued_private.fleet_accepted_v1)',
  $a$clued_private.fleet_package_generation_v1(prior.version)>=clued_private.fleet_package_generation_v1(p_accepted.version)$a$,
  $r$coalesce(clued_private.fleet_version_order_v1(prior.version),0)>=coalesce(clued_private.fleet_version_order_v1(p_accepted.version),0)$r$);

-- 封存排序与 current 判定、上一封存。
select pg_temp.fleet_gate_patch('clued_private.fleet_seals_v1(uuid,uuid)',
  $a$order by clued_private.fleet_package_generation_v1(a.version) desc,$a$,
  $r$order by coalesce(clued_private.fleet_version_order_v1(a.version),0) desc,$r$);
select pg_temp.fleet_gate_patch('clued_private.fleet_previous_seal_v1(uuid,text,text)',
  $a$clued_private.fleet_package_generation_v1(a.version)<clued_private.fleet_package_generation_v1(v)$a$,
  $r$coalesce(clued_private.fleet_version_order_v1(a.version),0)<coalesce(clued_private.fleet_version_order_v1(v),0)$r$);
select pg_temp.fleet_gate_patch('clued_private.fleet_previous_seal_v1(uuid,text,text)',
  $a$order by clued_private.fleet_package_generation_v1(a.version) desc,a.sealed_at desc,a.grant_id desc limit 1) p$a$,
  $r$order by coalesce(clued_private.fleet_version_order_v1(a.version),0) desc,a.sealed_at desc,a.grant_id desc limit 1) p$r$);

-- 节点目标：未封存的 >=25 版本报 pending_seal；排序里 >=25 取比较键、其余落 0（与旧写法同形，<25 的 g 仍落 0）。
select pg_temp.fleet_gate_patch('clued_private.fleet_node_target_v1(uuid,uuid)',
  $a$case when clued_private.fleet_package_generation_v1(a.version)>=25 and a.sealed_at is null$a$,
  $r$case when coalesce(clued_private.fleet_version_order_v1(a.version),0)>=25 and a.sealed_at is null$r$);
select pg_temp.fleet_gate_patch('clued_private.fleet_node_target_v1(uuid,uuid)',
  $a$case when clued_private.fleet_package_generation_v1(a.version)>=25
    then clued_private.fleet_package_generation_v1(a.version) else 0 end desc,$a$,
  $r$case when coalesce(clued_private.fleet_version_order_v1(a.version),0)>=25
    then clued_private.fleet_version_order_v1(a.version) else 0 end desc,$r$);

-- 通知标签与标题：v 串原样写“版本 <v 串>”，与页面 app/confirm/[id]/page.tsx 的“版本 <v 串>”一个字不差；g 串与旧串文案不变。
select pg_temp.fleet_gate_patch('clued_private.fleet_package_label_v1(text)',
  $a$select case when clued_private.fleet_package_generation_v1(p_version)=0 then null
    when char_length(p_version)<12 then p_version$a$,
  $r$select case when clued_private.fleet_version_order_v1(p_version) is null then null
    when left(p_version,1)='v' or char_length(p_version)<12 then p_version$r$);
select pg_temp.fleet_gate_patch('clued_private.owner_request_notice_v1(clued_private.owner_requests_v1)',
  $a$'通用节点包 '||coalesce(clued_private.fleet_package_label_v1(p.parts[2]),p.parts[2])$a$,
  $r$case when left(p.parts[2],1)='v' and clued_private.fleet_version_order_v1(p.parts[2]) is not null
          then '版本 '||p.parts[2]
          else '通用节点包 '||coalesce(clued_private.fleet_package_label_v1(p.parts[2]),p.parts[2]) end$r$);

drop function pg_temp.fleet_gate_patch(regprocedure,text,text);

-- 收尾自检：库里除 ci_train_fleet_v1 外不得再有函数体引用 fleet_package_generation_v1。
-- ci_train_fleet_v1 的旧数字列（给旧页面的数字字段，v 版本下为 null）留给清理阶段与旧函数一起删。漏改一处，这里整条迁移失败。
do $$
declare bad text;
begin
  select string_agg(p.oid::regprocedure::text,', ' order by p.oid::regprocedure::text) into bad
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname not in ('pg_catalog','information_schema') and n.nspname not like 'pg\_%'
    and p.prosrc like '%fleet_package_generation_v1%'
    and p.oid<>'clued_private.ci_train_fleet_v1(uuid,uuid)'::regprocedure;
  if bad is not null then
    raise exception 'fleet_version_gates_still_on_generation: %',bad; end if;
end $$;
