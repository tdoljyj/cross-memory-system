-- 16fe183c: restore and reclassify_scope also check the resulting depends_on (the two places that check it on
-- create and update). close is unchanged. The current body is patched at an exact anchor, so a drifted body
-- stops the migration.
set local lock_timeout='5s';

do $migration$
-- Some production bodies carry CRLF line breaks; the anchor is LF.
declare body text:=replace(pg_get_functiondef(
    'whimwren_private.record_mutation_core(uuid,uuid,jsonb,text)'::regprocedure),E'\r\n',E'\n');
  anchor text:=$a$if v_record_type='task' and v_relations->'depends_on' is distinct from v_record.relations->'depends_on' then$a$;
  replacement text:=$r$if v_record_type='task' and (v_operation in ('restore','reclassify_scope') or v_relations->'depends_on' is distinct from v_record.relations->'depends_on') then$r$;
begin
  if length(body)-length(replace(body,anchor,''))<>length(anchor)*2 then
    raise exception 'task_dependency_restore_anchor_mismatch';
  end if;
  execute replace(body,anchor,replacement);
end $migration$;
