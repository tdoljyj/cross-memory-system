-- b886f783 PR-D：在班前缀判定的公开匿名读取（PLAN-b886f783-prd §1.4）。
-- 只包一层 clued_private.fleet_version_prefix_v1()：每台在班节点的最新交付证据都读得出 v 串时返回 'v'，否则 'g'（全局判定）。
-- 发布端在分配版本串之前读它；读不到（迁移未应用、网络、权限）一律退 g，不挡发布。
-- 只给 anon 执行：这条读取走发布机的匿名通道，与 public.clued_fleet_accept_status_v1 同一写法（先例 20261125100000）。
create or replace function public.clued_fleet_version_prefix_v1() returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select jsonb_build_object('prefix', clued_private.fleet_version_prefix_v1());
$$;

revoke all privileges on function public.clued_fleet_version_prefix_v1() from public, anon, authenticated, service_role, clued_worker_gateway;
grant execute on function public.clued_fleet_version_prefix_v1() to anon;

notify pgrst, 'reload schema';
