-- clued-release: breaking 删三个 clued_resident_failover_* RPC：调用者（/bindings/failover 页）与本迁移同 PR 删除，自动接管 PR-A/PR-B 起已关
-- Task 53326f79 PR-C 迁移 1：节点常驻旧路的服务端接管函数删净。
-- 三个 public.clued_resident_failover_* RPC 自 PR-A（20261125060000 关掉自动接管）与 PR-B
-- （20261126110000 删接管执行器）之后再无调用者；/bindings/failover 页与 /bindings 上指向它的
-- 入口链接同删。public.clued_binding_role_handover_v1 与 /bindings 页对它的调用保留（Owner 取舍）。
-- 旧迁移里的 revoke/grant 名单与 pg_get_functiondef 引用都排在本迁移之前，重放链不受影响。
drop function if exists public.clued_resident_failover_confirmation_issue_v1(jsonb);
drop function if exists public.clued_resident_failover_set_v1(jsonb);
drop function if exists public.clued_resident_failover_v1(jsonb);
notify pgrst,'reload schema';
