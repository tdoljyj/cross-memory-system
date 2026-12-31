-- 06f340c3: whimwren_mcp_restore spends its statement budget recomputing which scopes a connection may read.
-- A: the decision notice computed that list once per claimed Task; it now computes it once per call.
-- B: the list asked for every action of every scope (audit, close, read, restore, write) and kept only read; it now
--    asks for read alone. authorization_effective_actions_v13 is unchanged and remains the answer for every other use.
-- No table, index, row, grant or signature of an existing function changes.
-- Rollback: a new forward migration that applies the same anchors reversed (replacement -> anchor) and drops
-- binding_scope_readable_v1.
-- Give up rather than queue behind a long statement and block every reader.
set local lock_timeout='5s';

-- B mirrors the read branch of authorization_effective_actions_v13: stop if that function is not the one mirrored.
-- The digest folds whimwren_* back to clued_* before hashing, so one pin holds before and after the rename: a legacy
-- replay reads the clued body (folding is a no-op), the chain reads the whimwren body (folding reduces it to the same
-- text). Both reduce to df92abc6..., matching the repository's rule that a body review hash is rename-invariant.
do $$ begin
  if (select md5(replace(replace(prosrc,E'\r\n',E'\n'),'whimwren_','clued_')) from pg_proc
      where oid='whimwren_private.authorization_effective_actions_v13(uuid,text,text,text)'::regprocedure)
     <>'df92abc60ae7b05fc987fa9b8d6bff11' then
    raise exception 'resume_read_scope_source_drift: authorization_effective_actions_v13';
  end if;
end $$;

-- Volatile like the function it mirrors: the binding row is locked FOR SHARE.
create function whimwren_private.binding_scope_readable_v1(p_binding uuid,p_scope text) returns boolean
language plpgsql security definer set search_path='' as $$
declare b public.whimwren_agent_bindings; e whimwren_private.authorization_entries_v12;
begin
  select * into b from public.whimwren_agent_bindings where id=p_binding for share;
  if not found or b.revoked_at is not null or (to_jsonb(b)->>'expires_at')::timestamptz<=clock_timestamp() then return false; end if;
  select * into e from whimwren_private.authorization_entries_v12
    where binding_id=p_binding and resource_kind='scope' and resource_id=p_scope and environment='canonical';
  if not found then return false; end if;
  if not(p_scope=any(b.context_keys) or '*'=any(b.context_keys)) then return false; end if;
  if not coalesce('read'=any(e.actions),false) then return false; end if;
  if not coalesce('context:read'=any(b.scopes),false) then return false; end if;
  begin
    perform whimwren_private.authorization_assert_entry_v12(p_binding,'scope',p_scope,'canonical','read');
  exception when insufficient_privilege then return false;
  end;
  return true;
end $$;
revoke all on function whimwren_private.binding_scope_readable_v1(uuid,text)
  from public,anon,authenticated,service_role;

-- Current bodies are patched at exact anchors (CRLF normalized first), so a drifted body stops the migration.
create function pg_temp.resume_read_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
declare body text:=replace(pg_get_functiondef(sig::regprocedure),E'\r\n',E'\n');
  wanted text:=replace(anchor,E'\r\n',E'\n'); found_count integer;
begin
  found_count:=(length(body)-length(replace(body,wanted,'')))/length(wanted);
  if found_count<>1 then
    raise exception 'resume_read_scope_anchor_mismatch: % found % / %',sig,found_count,left(wanted,80);
  end if;
  execute replace(body,wanted,replace(replacement,E'\r\n',E'\n'));
end $$;

-- B
select pg_temp.resume_read_patch('whimwren_private.binding_read_scopes_v2(uuid,uuid)',
  $a$        and 'read'=any(whimwren_private.authorization_effective_actions_v13(
          b.id,'scope',e.resource_id,'canonical'));$a$,
  $r$        and whimwren_private.binding_scope_readable_v1(b.id,e.resource_id);$r$);

-- A: an uncorrelated scalar subquery is evaluated once, and only when a claimed Task needs it.
-- decision_notices_v1 creates decision_notice_live_v1 and belongs to the scope-migration set some replays exclude,
-- so patch it only when it is present; those chains still migrate, and the full chain always has it.
do $$ begin
  if to_regprocedure('whimwren_private.decision_notice_live_v1(uuid,uuid,text,uuid,integer)') is not null then
    perform pg_temp.resume_read_patch('whimwren_private.decision_notice_live_v1(uuid,uuid,text,uuid,integer)',
      $a$whimwren_private.decision_notice_open_v1(p_user,whimwren_private.binding_read_scopes_v2(p_user,p_binding),p_scope,$a$,
      $r$whimwren_private.decision_notice_open_v1(p_user,(select whimwren_private.binding_read_scopes_v2(p_user,p_binding)),p_scope,$r$);
  end if;
end $$;

drop function pg_temp.resume_read_patch(text,text,text);
