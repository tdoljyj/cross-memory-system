-- Rollback for 20270102163000_red_pr_report_v1.sql: removes the red-pr OAuth
-- dispatch arm, the five public RPCs, the private notice helper and the two
-- tables. Recorded red states go with the table; the Owner's devices and the
-- VAPID pair stay, as owner requests and advisories still use them.
begin;
set local lock_timeout='5s';
do $patch$
declare v_def text; v_anchor text:=$a$    when 'whimwren_red_pr_reminders' then return public.whimwren_red_pr_reminders_v1(v_binding.token_hash,v_input);
$a$; v_count integer;
begin
  v_def:=replace(pg_catalog.pg_get_functiondef('public.whimwren_oauth_call(text,jsonb)'::regprocedure),E'\r\n',E'\n');
  v_count:=(length(v_def)-length(replace(v_def,v_anchor,'')))/length(v_anchor);
  if v_count=1 then
    execute replace(v_def,v_anchor,'');
  end if;
end $patch$;
drop function if exists public.whimwren_red_pr_notify_settings_v1(jsonb);
drop function if exists public.whimwren_red_pr_notify_report_v1(text,jsonb);
drop function if exists public.whimwren_red_pr_notify_due_v1(text,jsonb);
drop function if exists public.whimwren_red_pr_reminders_v1(text,jsonb);
drop function if exists public.whimwren_red_pr_report_v1(text,jsonb);
drop function if exists whimwren_private.red_pr_notice_v1(public.whimwren_agent_bindings,whimwren_private.red_pr_states_v1);
drop table if exists whimwren_private.red_pr_owner_notify_settings_v1;
drop table if exists whimwren_private.red_pr_states_v1;
notify pgrst,'reload schema';
commit;
