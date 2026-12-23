-- search_context computes only the rows it needs (Task 804b6c51). The public
-- whimwren_mcp_search_context often ran into the 3 s statement_timeout: it
-- called the scope predicate once per record and event, scored every row in
-- plpgsql and ran the currentness fence on up to 2001 candidates for a page
-- of ten. Results, order, paging, caps and authorization are unchanged.
-- * search_scope_allowed_v2 has a SET clause, so it is never inlined; its CASE
--   expression is written out at the four call sites (the function is kept).
-- * The scorer is called only for a row that holds the whole query or any one
--   term. That is necessary for a score above 0, and the minimum score is
--   always above 0, so no kept row is skipped.
-- * With at most v_cap candidates the record fence stops after the rows the
--   page can use (v_cursor+v_limit+1). Above v_cap it still counts to v_cap+1,
--   so record_candidates_capped is as before.
-- * The successor check sits with the fence in one offset-0 lateral, so both
--   run row by row in rank order and the limit can stop them.
--
-- The definition is rewritten in place from the deployed one, as
-- 20261006060000 and 20261010030000 did; an anchor that does not occur exactly
-- as often as expected stops the migration.

do $migration$
declare
  body text := pg_catalog.pg_get_functiondef('public.whimwren_mcp_search_context(text,jsonb)'::regprocedure);
  item record;
  found_count integer;
begin
  for item in
    select * from (values
      -- 1. Scope predicate written out: records.
      ($o$whimwren_private.search_scope_allowed_v2(
        coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end),
        v_scope_mode,v_canonical_scope,v_read_scopes)$o$,
       $n$case when coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end) is null then false
        when v_scope_mode='context' then coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end)=v_canonical_scope
          and (v_read_scopes is null or coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end)=any(v_read_scopes))
        else coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end)<>'profile'
          and (v_read_scopes is null or coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end)=any(v_read_scopes)) end$n$, 1),
      -- Checkpoints, all-scope mode.
      ($o$whimwren_private.search_scope_allowed_v2(cs.scope,'all',null,v_read_scopes)$o$,
       $n$case when cs.scope is null then false
          when 'all'='context' then cs.scope=null and (v_read_scopes is null or cs.scope=any(v_read_scopes))
          else cs.scope<>'profile' and (v_read_scopes is null or cs.scope=any(v_read_scopes)) end$n$, 1),
      -- Events, context mode.
      ($o$whimwren_private.search_scope_allowed_v2(tc.canonical_scope,'context',v_canonical_scope,v_read_scopes)$o$,
       $n$case when tc.canonical_scope is null then false
              when 'context'='context' then tc.canonical_scope=v_canonical_scope and (v_read_scopes is null or tc.canonical_scope=any(v_read_scopes))
              else tc.canonical_scope<>'profile' and (v_read_scopes is null or tc.canonical_scope=any(v_read_scopes)) end$n$, 1),
      -- Events, all-scope mode.
      ($o$whimwren_private.search_scope_allowed_v2(
          coalesce(tc.canonical_scope,cs.scope),'all',null,v_read_scopes)$o$,
       $n$case when coalesce(tc.canonical_scope,cs.scope) is null then false
          when 'all'='context' then coalesce(tc.canonical_scope,cs.scope)=null
            and (v_read_scopes is null or coalesce(tc.canonical_scope,cs.scope)=any(v_read_scopes))
          else coalesce(tc.canonical_scope,cs.scope)<>'profile'
            and (v_read_scopes is null or coalesce(tc.canonical_scope,cs.scope)=any(v_read_scopes)) end$n$, 1),
      -- 2. Score only rows with the whole query or a term (records, checkpoints, events).
      ($o$cross join lateral (select whimwren_private.search_score_lc_v1(t.hay,v_query_lc,v_terms) score offset 0) sc$o$,
       $n$cross join lateral (select case when strpos(t.hay,v_query_lc)>0
        or exists(select 1 from unnest(v_terms) q(term) where strpos(t.hay,q.term)>0)
      then whimwren_private.search_score_lc_v1(t.hay,v_query_lc,v_terms) else 0 end score offset 0) sc$n$, 3),
      -- 3. Successor check beside the fence, row by row.
      ($o$    cross join lateral (select whimwren_private.record_currentness_fence(v_binding.user_id,h.id,v_read_scopes) fence offset 0) f
    where v_include_history or (f.fence='CURRENT'
      and not exists(select 1 from public.whimwren_memories successor where successor.user_id=h.user_id and successor.supersedes_id=h.id))$o$,
       $n$    cross join lateral (select whimwren_private.record_currentness_fence(v_binding.user_id,h.id,v_read_scopes) fence,
      not exists(select 1 from public.whimwren_memories successor where successor.user_id=h.user_id and successor.supersedes_id=h.id) unsucceeded offset 0) f
    where v_include_history or (f.fence='CURRENT' and f.unsucceeded)$n$, 1),
      -- 4. The record fence stops at the page unless the candidates can exceed the cap.
      ($o$    order by h.score desc,h.updated_at desc,h.id
    limit v_cap+1$o$,
       $n$    order by h.score desc,h.updated_at desc,h.id
    limit (select case when count(*)>v_cap then v_cap+1 else v_cursor+v_limit+1 end from record_hits)$n$, 1)
    ) as t(old_text, new_text, expected)
  loop
    found_count := (length(body) - length(replace(body, item.old_text, ''))) / length(item.old_text);
    if found_count <> item.expected then
      raise exception 'search_context_lazy_fence_definition_mismatch: % occurrence(s), expected % of %',
        found_count, item.expected, left(item.old_text, 80);
    end if;
    body := replace(body, item.old_text, item.new_text);
  end loop;
  execute body;
end $migration$;
