-- 原地摘牌行的对象已不是当前目标即为过时：重装资格与 delist 门一致，过时行走回重装主路径（d81efffe）。
-- 当前目标上的原地摘牌仍判不可重装，真实在途的原地升级不被重装抢走（与 20261206130000 让位对称）。
create or replace function clued_private.fleet_reinstall_eligible_v1(m clued_private.fleet_maintenance_v1, target uuid)
returns boolean language sql immutable set search_path='' as $$
  select target is not null and not coalesce((m).owner_repair_required,false) and
    (coalesce((m).state,'available') in ('available','returned') or
      coalesce((m).state='delisted' and ((m).method='reinstall' or
        ((m).method='in_place' and (m).grant_id is distinct from target) or
        ((m).method='handover' and (m).grant_id=target)),false))
$$;
