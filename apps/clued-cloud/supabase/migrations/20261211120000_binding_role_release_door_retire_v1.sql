-- clued-release: breaking drops clued_private.release_door_install_v1(text): only the migration login could run it, it ran once in production on 11-19, and no Worker calls it
-- release-door role retirement (task 57445713): the release door authenticates the database
-- login (20261119130000_release_door_db_identity_v1); this role has no readers left. Snapshot
-- every release-door row into one retire receipt per user, delete the rows, tighten the role
-- check, drop the role from the title, the list and the confirmation-issue functions, and drop
-- the one-shot install. ASCII comments only.

lock table clued_private.binding_roles_v1 in access exclusive mode;

insert into public.clued_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
select r.user_id,null,'global','binding_role_retire','binding_role','release-door',1,
  jsonb_build_object('receipt_kind','BINDING_ROLE_RETIRED','role','release-door','principal','release_migration',
    'database_login',session_user::text,'rows',jsonb_agg(to_jsonb(r) order by r.id))
from clued_private.binding_roles_v1 r where r.role='release-door' group by r.user_id;

delete from clued_private.binding_roles_v1 where role='release-door';

alter table clued_private.binding_roles_v1 drop constraint binding_roles_v1_role_check,
  add constraint binding_roles_v1_role_check check (role in ('ci-admission','resident-upgrade'));

create or replace function clued_private.binding_role_title_v1(p_role text) returns text
language sql immutable set search_path='' as $$
  select case p_role
    when 'ci-admission' then 'GitHub CI 准入（绑定 PR、计入 CI 额度、手动触发准入、合并后采纳）'
    when 'resident-upgrade' then '常驻节点升级门口（消费本节点的原地升级授权）' end
$$;

-- Rewrites one exact, unique piece of a function's current text; a missing
-- function or an anchor that is absent or repeated stops the migration.
create function pg_temp.retire_patch(sig text,anchor text,replacement text)
returns void language plpgsql as $$
declare def text:=pg_get_functiondef(sig::regprocedure);
begin
  if (length(def)-length(replace(def,anchor,'')))<>length(anchor) then
    raise exception 'release_door_retire_patch_anchor_mismatch: %',sig;
  end if;
  execute replace(def,anchor,replacement);
end $$;

select pg_temp.retire_patch('public.clued_binding_roles_list_v1(jsonb)',
$a$      jsonb_build_object('role','release-door','title',clued_private.binding_role_title_v1('release-door'),
        'required_scope','context:write',
        'marked',exists(select 1 from clued_private.binding_roles_v1 r
          where r.user_id=v_owner and r.role='release-door' and r.revoked_at is null)),
$a$,
$r$$r$);

select pg_temp.retire_patch('public.clued_binding_role_confirmation_issue_v1(jsonb)',
$a$    if v_role is null or v_role not in ('ci-admission','release-door','resident-upgrade') then$a$,
$r$    if v_role is null or v_role not in ('ci-admission','resident-upgrade') then$r$);

drop function clued_private.release_door_install_v1(text);

drop function pg_temp.retire_patch(text,text,text);

notify pgrst,'reload schema';
