-- BUG-20261007-003 (Task 48c7bc24): whimwren_audit_receipts only matched the
-- caller's context_key, so M1 write receipts (context_key 'm1:<operation>',
-- plus ':conflict:' / ':hash-mismatch:' variants) were invisible from
-- 'global' or 'project:<id>', and the returned rows carried neither status
-- nor error_code. Production already held hundreds of rejected/failed M1
-- receipts no Agent could see through a normal path.
--
-- Fix: an audit:read query also returns the same Owner's M1 receipts, and
-- every row now carries context_key, status, error_code and
-- operation_family. No request content is returned: metadata handling is
-- unchanged (including the profile redaction from 20261223190000), and
-- target_refs / payload hashes stay out.
--
-- Anchor patch, same pattern as 20261223190000: the measurement branch of
-- whimwren_mcp_audit_receipts is untouched; only the plain receipts select
-- changes.

create function pg_temp.audit_receipt_patch(sig text,anchor text,replacement text,expected integer default 1) returns void
language plpgsql as $$
declare body text:=replace(pg_get_functiondef(sig::regprocedure),E'\r\n',E'\n');
begin
  if length(body)-length(replace(body,anchor,''))<>length(anchor)*expected then
    raise exception 'audit_receipt_patch anchor count mismatch for %',sig; end if;
  execute replace(body,anchor,replacement);
end $$;

-- Anchor stops before the metadata expression: independent-successor
-- replays install this migration without the scope migrations
-- (20261223190000), where metadata is still plain r.metadata, and with
-- them, where it is the profile-redaction case. Both share this prefix.
select pg_temp.audit_receipt_patch('public.whimwren_mcp_audit_receipts(text,jsonb)',
  $a$'binding_id',r.binding_id,'metadata',$a$,
  $r$'binding_id',r.binding_id,'context_key',r.context_key,
      'status',r.status,'error_code',r.error_code,'operation_family',r.operation_family,
      'metadata',$r$);

select pg_temp.audit_receipt_patch('public.whimwren_mcp_audit_receipts(text,jsonb)',
  $a$r.context_key=v_context_key$a$,
  $r$(r.context_key=v_context_key or r.context_key like 'm1:%')$r$);

drop function pg_temp.audit_receipt_patch(text,text,text,integer);
