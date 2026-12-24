-- search_context without a match (Task 2b8ee046). The low_confidence rows of
-- 20261224224000 read the record of every text that holds a probe term before
-- they weigh one: 3547 records and 2.3 s for one question in production, which
-- ended in the statement timeout.
--
-- The texts are now grouped by the terms seen in them. The groups with the most
-- terms come first, each gives at most 60 records, and reading stops at 600. A
-- rare term makes a small group, so its records stay in. The limits count only
-- records this Binding may read, and the order inside them depends only on the
-- row itself: what a Binding cannot read costs time but moves nothing.
do $migration$
declare
  body text := pg_catalog.pg_get_functiondef('public.whimwren_mcp_search_context(text,jsonb)'::regprocedure);
  item record;
  found_count integer;
begin
  for item in
    select * from (values
      ($o$    with readable as materialized (
      -- Before the weights: what this Binding cannot read must not move the order.
      select m.id,m.updated_at,x.seen,s.record_scope
      from unnest(v_near_ids,v_near_seen) x(id,seen)
      cross join lateral$o$,
       $n$    with near_sets as materialized (
      select x.seen,array_agg(x.id order by x.id) ids
      from unnest(v_near_ids,v_near_seen) x(id,seen) group by x.seen
    ), readable as materialized (
      -- Before the weights: what this Binding cannot read must not move the order.
      select g.id,g.updated_at,n.seen,g.record_scope
      from (select * from near_sets order by bit_count(seen::bit(64)) desc,seen) n
      cross join lateral (
      select m.id,m.updated_at,s.record_scope
      from unnest(n.ids) with ordinality x(id,position)
      cross join lateral$n$),
      ($o$          and coalesce(m.lifecycle_status,'active') not in ('archived','revoked','cancelled')))
    ), seen_weights as materialized ($o$,
       $n$          and coalesce(m.lifecycle_status,'active') not in ('archived','revoked','cancelled')))
      limit 60) g
      limit 600
    ), seen_weights as materialized ($n$)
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
