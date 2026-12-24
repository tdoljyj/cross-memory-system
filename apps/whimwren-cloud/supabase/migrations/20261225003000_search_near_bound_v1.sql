-- search_context without a match (Task 2b8ee046). The low_confidence rows of
-- 20261224224000 looked up the record of every text that holds a probe term one
-- by one: 3547 lookups for one question in production. They are now read in one
-- pass over the records and joined. Rows, scope rules, weights and order are
-- unchanged.
-- "is not distinct from" keeps the planner off the (user_id, updated_at) index,
-- which would visit a page per record; user_id is never null. offset 0 keeps the
-- join condition out of the subquery, so it is not a lookup by ID again.
do $migration$
declare
  body text := replace(pg_catalog.pg_get_functiondef('public.whimwren_mcp_search_context(text,jsonb)'::regprocedure),E'\r\n',E'\n');
  item record;
  found_count integer;
begin
  for item in
    select * from (values
      ($o$      from unnest(v_near_ids,v_near_seen) x(id,seen)
      cross join lateral (select r.* from public.whimwren_memories r
        where r.id=x.id and r.user_id=v_binding.user_id offset 0) m
$o$,
       $n$      from unnest(v_near_ids,v_near_seen) x(id,seen)
      join (select r.id,r.updated_at,r.canonical_scope,r.project_id,r.scope,r.archived_at,r.merged_into_record_id,r.status,r.lifecycle_status
        from public.whimwren_memories r where r.user_id is not distinct from v_binding.user_id offset 0) m on m.id=x.id
$n$)
    ) as t(old_text, new_text)
  loop
    found_count := (length(body) - length(replace(body, item.old_text, ''))) / length(item.old_text);
    if found_count <> 1 then
      raise exception 'search_near_bound_definition_mismatch: % occurrence(s), expected 1 of %',
        found_count, left(item.old_text, 80);
    end if;
    body := replace(body, item.old_text, item.new_text);
  end loop;
  execute body;
end $migration$;
