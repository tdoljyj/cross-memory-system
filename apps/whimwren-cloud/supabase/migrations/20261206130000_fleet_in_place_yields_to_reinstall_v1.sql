-- 同一目标的重装未放回时，原地升级摘牌让路等待（55000），探询的 install_ready 对重装行恒为 false，防止 broker 借用重装操作号。

create function pg_temp.yield_patch(sig text,anchor text,replacement text,times integer default 1,
  anchor2 text default null,replacement2 text default null) returns void
language plpgsql as $$
declare body text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor)*times
    or (anchor2 is not null and (length(body)-length(replace(body,anchor2,'')))<>length(anchor2)) then
    raise exception 'fleet_in_place_yield_patch_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  body:=replace(body,anchor,replacement);
  if anchor2 is not null then body:=replace(body,anchor2,replacement2); end if;
  execute body;
end $$;

select pg_temp.yield_patch('clued_private.fleet_maintenance_request_v1(uuid,uuid,jsonb)',
$a$        if m.state='reserve'
          or (m.owner_repair_required and caller is not null) then raise exception 'fleet_maintenance_operation_conflict'; end if;$a$,
$r$        if method='in_place' and m.state='delisted' and m.method='reinstall' and m.grant_id=target then
          raise exception 'fleet_maintenance_reinstall_in_progress' using errcode='55000'; end if;
        if m.state='reserve'
          or (m.owner_repair_required and caller is not null) then raise exception 'fleet_maintenance_operation_conflict'; end if;$r$);

select pg_temp.yield_patch('clued_private.fleet_probe_targets_v1(uuid,uuid)',
$a$'install_ready',coalesce(ready,false),$a$,
$r$'install_ready',coalesce(ready,false) and m.method is distinct from 'reinstall',$r$);
