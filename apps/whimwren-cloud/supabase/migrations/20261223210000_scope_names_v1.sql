-- ScopeModel v0.1 §1.2, §4.1, §8 step 2 (Task 7d3fccaf): one database source for the
-- display names of the two personal scopes, matching apps/whimwren-cloud/lib/scope-names.ts.
-- Scope ids, stored grants and records are not changed. Every view that spelled a name
-- itself now asks this function. The saved-notes query also accepts the profile scope,
-- which its owner scope list already contains.
set local lock_timeout='5s';

create function whimwren_private.scope_display_name_v1(p_scope text) returns text
language sql immutable parallel safe set search_path='' as $$
  select case p_scope when 'profile' then '个人资料' when 'global' then '日常' end
$$;
revoke all on function whimwren_private.scope_display_name_v1(text) from public,anon,authenticated,service_role;
comment on function whimwren_private.scope_display_name_v1(text) is
  'Display name of a personal scope; null for any other id. Keep equal to lib/scope-names.ts.';

create function pg_temp.scope_name_patch(p_signature text,p_anchor text,p_replacement text) returns void
language plpgsql as $$
declare
  body text:=pg_get_functiondef(p_signature::regprocedure);
begin
  if length(body)-length(replace(body,p_anchor,''))<>length(p_anchor) then
    raise exception 'scope_name_anchor_mismatch: % / %',p_signature,left(p_anchor,80);
  end if;
  execute replace(body,p_anchor,p_replacement);
end $$;

select pg_temp.scope_name_patch('whimwren_private.authorization_resources_v2(uuid,text[])',
  $a$('global','个人记录'),('profile','个人资料')$a$,
  $r$('global',whimwren_private.scope_display_name_v1('global')),('profile',whimwren_private.scope_display_name_v1('profile'))$r$);

select pg_temp.scope_name_patch('whimwren_private.authorization_resource_metadata_v2(uuid,text,text,text,uuid)',
  $a$when 'global' then '个人记录' when 'profile' then '个人资料'$a$,
  $r$when 'global' then whimwren_private.scope_display_name_v1('global') when 'profile' then whimwren_private.scope_display_name_v1('profile')$r$);

select pg_temp.scope_name_patch('whimwren_private.owner_grant_view_v1(uuid,jsonb)',
  $a$when 'global' then '个人记录'$a$,
  $r$when 'global' then whimwren_private.scope_display_name_v1('global')$r$);
select pg_temp.scope_name_patch('whimwren_private.owner_grant_view_v1(uuid,jsonb)',
  $a$when 'profile' then '个人资料'$a$,
  $r$when 'profile' then whimwren_private.scope_display_name_v1('profile')$r$);

select pg_temp.scope_name_patch('whimwren_private.owner_grant_view_before_contexts_v2(uuid,jsonb)',
  $a$when 'global' then '个人记忆' when 'profile' then '个人资料'$a$,
  $r$when 'global' then whimwren_private.scope_display_name_v1('global') when 'profile' then whimwren_private.scope_display_name_v1('profile')$r$);

select pg_temp.scope_name_patch('whimwren_private.authorization_precise_view_v2(uuid,jsonb)',
  $a$case p_choices->>'resource_id' when 'global' then '个人记录' else '个人资料' end$a$,
  $r$whimwren_private.scope_display_name_v1(case p_choices->>'resource_id' when 'global' then 'global' else 'profile' end)$r$);

-- §2.2: the saved-notes page can query the profile scope by itself. The caller's scope
-- list still decides access: `v_scope=any(v_scopes)` follows this format check.
select pg_temp.scope_name_patch('public.whimwren_imprint_read_before_associations_v1(jsonb)',
  $a$v_scope not in ('all','global')$a$,
  $r$v_scope not in ('all','global','profile')$r$);

drop function pg_temp.scope_name_patch(text,text,text);
notify pgrst,'reload schema';
