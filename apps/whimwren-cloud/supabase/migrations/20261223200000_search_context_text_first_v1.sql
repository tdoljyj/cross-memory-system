-- search_context reads the stored texts first (Task 804b6c51). Every search
-- still read all records and events of the account and looked their texts up
-- one by one; it also resolved every context that ever had an event. Now one
-- scan of search_text_v1 finds the hits and records, checkpoints, events and
-- carriers are fetched by key for those hits only. Results, order, paging,
-- caps, visibility and authorization are unchanged.
-- * The coarse filter probes n-k+1 of the n terms, the longest ones, where k
--   is the number of terms the minimum score needs: a row holding k terms
--   holds one of them, and a row holding the whole query holds every term.
--   With no term it probes the whole query.
-- * A row without a stored text is no longer scored from its source row. The
--   triggers of 20261010030000 keep the texts in step; the backfill of that
--   migration runs again here first.
-- * A full row is read after the candidates are ordered and capped; the steps
--   before carry keys and sort values only. offset 0 keeps each lookup a
--   nested loop by key.
--
-- The definition is rewritten in place from the deployed one, as
-- 20261223170000 did: the body 20261223190000 left, profile read checks
-- included. An anchor that does not occur exactly once stops the migration.

insert into whimwren_private.search_text_v1(user_id,source,source_id,text_lc)
  select m.user_id,'record',m.id::text,whimwren_private.search_text_record_v1(m.title,m.content,m.type_fields) from public.whimwren_memories m
  union all
  select c.user_id,'checkpoint',c.id::text,whimwren_private.search_text_checkpoint_v1(c.summary,c.next_action,c.snapshot) from public.whimwren_context_checkpoints c
  union all
  select e.user_id,'event',e.id::text,whimwren_private.search_text_event_v1(e.payload) from public.whimwren_context_events e
on conflict (user_id,source,source_id) do nothing;

do $migration$
declare
  body text := pg_catalog.pg_get_functiondef('public.whimwren_mcp_search_context(text,jsonb)'::regprocedure);
  item record;
  found_count integer;
begin
  for item in
    select * from (values
      -- 1. The probe terms.
      ($o$  v_read_scopes text[]; v_can_read_profile boolean; v_terms text[]; v_min_score numeric;
$o$,
       $n$  v_read_scopes text[]; v_can_read_profile boolean; v_terms text[]; v_min_score numeric; v_probes text[];
$n$),
      ($o$  v_min_score:=whimwren_private.search_min_score_v1(v_terms);
$o$,
       $n$  v_min_score:=whimwren_private.search_min_score_v1(v_terms);
  v_probes:=case when coalesce(cardinality(v_terms),0)=0 then array[v_query_lc]
    else (select array_agg(x.t) from (select q.t from unnest(v_terms) q(t)
      order by char_length(q.t) desc,q.t
      limit cardinality(v_terms)-ceil(cardinality(v_terms)*v_min_score)::integer+1) x) end;
$n$),
      -- 2. Records: one scan of the texts, then the hit records by key.
      ($o$  with record_hits as materialized (
    -- Score once per row (offset 0 keeps the planner from inlining it).
    select m.*,sc.score,
      coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end) record_scope
    from public.whimwren_memories m
    left join whimwren_private.search_text_v1 st on st.user_id=m.user_id and st.source='record' and st.source_id=m.id::text
    cross join lateral (select coalesce(st.text_lc,whimwren_private.search_text_record_v1(m.title,m.content,m.type_fields)) hay offset 0) t
    cross join lateral (select case when strpos(t.hay,v_query_lc)>0
        or exists(select 1 from unnest(v_terms) q(term) where strpos(t.hay,q.term)>0)
      then whimwren_private.search_score_lc_v1(t.hay,v_query_lc,v_terms) else 0 end score offset 0) sc
    where m.user_id=v_binding.user_id
      and (case when$o$,
       $n$  with text_hits as materialized (
    -- The one scan of the stored texts. text_lc||'' reads a long text once.
    select h.source,h.source_id,h.score from (
      select st.source,st.source_id,
        case when exists(select 1 from unnest(v_probes) q(term) where strpos(t.hay,q.term)>0)
          then whimwren_private.search_score_lc_v1(t.hay,v_query_lc,v_terms) else 0 end score
      from whimwren_private.search_text_v1 st
      cross join lateral (select st.text_lc||'' hay offset 0) t
      where st.user_id=v_binding.user_id and (v_include_history or st.source<>'checkpoint')
      offset 0) h
    where h.score>=v_min_score
  ), record_hits as materialized (
    select m.id,m.user_id,m.updated_at,h.score,
      coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end) record_scope
    from (select source_id::uuid id,score from text_hits where source='record' offset 0) h
    cross join lateral (select r.* from public.whimwren_memories r
      where r.id=h.id and r.user_id=v_binding.user_id offset 0) m
    where (case when$n$),
      ($o$        and coalesce(m.lifecycle_status,'active') not in ('archived','revoked','cancelled')))
      and sc.score>=v_min_score
  ), record_matches as materialized ($o$,
       $n$        and coalesce(m.lifecycle_status,'active') not in ('archived','revoked','cancelled')))
  ), record_matches as materialized ($n$),
      -- 3. Checkpoints and events by key; only their contexts are resolved.
      ($o$  ), context_scopes as materialized (
    -- Each context is resolved to its effective scope once, not once per row.
    select k.context_key,whimwren_private.event_canonical_scope(v_binding.user_id,k.context_key) scope
    from (select distinct c.context_key from public.whimwren_context_checkpoints c
            where v_include_history and c.user_id=v_binding.user_id
          union
          select distinct e.context_key from public.whimwren_context_events e
            where e.user_id=v_binding.user_id) k
  ), checkpoint_hits as materialized (
    select c.*,sc.score from public.whimwren_context_checkpoints c
    left join context_scopes cs on cs.context_key=c.context_key
    left join whimwren_private.search_text_v1 st on st.user_id=c.user_id and st.source='checkpoint' and st.source_id=c.id::text
    cross join lateral (select coalesce(st.text_lc,whimwren_private.search_text_checkpoint_v1(c.summary,c.next_action,c.snapshot)) hay offset 0) t
    cross join lateral (select case when strpos(t.hay,v_query_lc)>0
        or exists(select 1 from unnest(v_terms) q(term) where strpos(t.hay,q.term)>0)
      then whimwren_private.search_score_lc_v1(t.hay,v_query_lc,v_terms) else 0 end score offset 0) sc
    where v_include_history and c.user_id=v_binding.user_id
      and ((v_scope_mode='context' and c.context_key=v_context_key)$o$,
       $n$  ), checkpoint_rows as materialized (
    select c.id,c.context_key,c.created_at,h.score
    from (select source_id::uuid id,score from text_hits where source='checkpoint' offset 0) h
    cross join lateral (select r.* from public.whimwren_context_checkpoints r
      where r.id=h.id and r.user_id=v_binding.user_id offset 0) c
    where v_include_history
  ), event_rows as materialized (
    select e.id,e.context_key,e.occurred_at,tc.event_id carrier_event_id,tc.canonical_scope carrier_scope,
      tc.carrier_state,h.score
    from (select source_id::bigint id,score from text_hits where source='event' offset 0) h
    cross join lateral (select r.* from public.whimwren_context_events r
      where r.id=h.id and r.user_id=v_binding.user_id offset 0) e
    left join lateral (select y.* from whimwren_private.event_truth_carriers y
      where y.event_id=e.id and y.user_id=e.user_id offset 0) tc on true
    where (e.audit_visibility='work_log' or (e.event_schema_version is null and e.audit_visibility is null)) and (v_include_history or (tc.visibility='work_log' and
        tc.carrier_state in ('ACTIVE_UNSTRUCTURED','ACTIVE_TYPED')))
  ), context_scopes as materialized (
    -- Each context of a hit is resolved to its effective scope once.
    select k.context_key,whimwren_private.event_canonical_scope(v_binding.user_id,k.context_key) scope
    from (select context_key from checkpoint_rows
          union
          select context_key from event_rows) k
  ), checkpoint_hits as materialized (
    select x.*,k.score from (
    select c.id,c.created_at,c.score from checkpoint_rows c
    left join context_scopes cs on cs.context_key=c.context_key
    where ((v_scope_mode='context' and c.context_key=v_context_key)$n$),
      ($o$          else cs.scope<>'profile' and (v_read_scopes is null or cs.scope=any(v_read_scopes)) end
        or (v_can_read_profile and cs.scope='profile'))))
      and sc.score>=v_min_score
    order by sc.score desc,c.created_at desc,c.id
    limit v_cap+1
  ), event_hits as materialized (
    select e.id,e.version,e.event_type,e.payload,e.occurred_at,e.target_refs,e.record_id,tc.carrier_state,sc.score,
      -- Target refs are resolved against the event's own scope in all-scope mode.
      case when v_scope_mode='all' then coalesce(tc.canonical_scope,cs.scope) else v_context_key end ref_scope
    from public.whimwren_context_events e
    left join whimwren_private.event_truth_carriers tc on tc.event_id=e.id and tc.user_id=e.user_id
    left join context_scopes cs on cs.context_key=e.context_key
    left join whimwren_private.search_text_v1 st on st.user_id=e.user_id and st.source='event' and st.source_id=e.id::text
    cross join lateral (select coalesce(st.text_lc,whimwren_private.search_text_event_v1(e.payload)) hay offset 0) t
    cross join lateral (select case when strpos(t.hay,v_query_lc)>0
        or exists(select 1 from unnest(v_terms) q(term) where strpos(t.hay,q.term)>0)
      then whimwren_private.search_score_lc_v1(t.hay,v_query_lc,v_terms) else 0 end score offset 0) sc
    where e.user_id=v_binding.user_id
      and ((v_scope_mode='context'$o$,
       $n$          else cs.scope<>'profile' and (v_read_scopes is null or cs.scope=any(v_read_scopes)) end
        or (v_can_read_profile and cs.scope='profile'))))
    order by c.score desc,c.created_at desc,c.id
    limit v_cap+1
    ) k
    cross join lateral (select r.* from public.whimwren_context_checkpoints r
      where r.id=k.id and r.user_id=v_binding.user_id offset 0) x
  ), event_hits as materialized (
    select x.id,x.version,x.event_type,x.payload,x.occurred_at,x.target_refs,x.record_id,k.carrier_state,k.score,k.ref_scope from (
    select e.id,e.occurred_at,tc.carrier_state,e.score,
      -- Target refs are resolved against the event's own scope in all-scope mode.
      case when v_scope_mode='all' then coalesce(tc.canonical_scope,cs.scope) else v_context_key end ref_scope
    from event_rows e
    cross join lateral (select e.carrier_event_id event_id,e.carrier_scope canonical_scope,e.carrier_state) tc
    left join context_scopes cs on cs.context_key=e.context_key
    where ((v_scope_mode='context'$n$),
      ($o$          else coalesce(tc.canonical_scope,cs.scope)<>'profile'
            and (v_read_scopes is null or coalesce(tc.canonical_scope,cs.scope)=any(v_read_scopes)) end
        or (v_can_read_profile and coalesce(tc.canonical_scope,cs.scope)='profile'))))
      and (e.audit_visibility='work_log' or (e.event_schema_version is null and e.audit_visibility is null)) and (v_include_history or (tc.visibility='work_log' and
        tc.carrier_state in ('ACTIVE_UNSTRUCTURED','ACTIVE_TYPED')))
      and sc.score>=v_min_score
    order by sc.score desc,e.occurred_at desc,e.id
    limit v_cap+1
  ), matches as ($o$,
       $n$          else coalesce(tc.canonical_scope,cs.scope)<>'profile'
            and (v_read_scopes is null or coalesce(tc.canonical_scope,cs.scope)=any(v_read_scopes)) end
        or (v_can_read_profile and coalesce(tc.canonical_scope,cs.scope)='profile'))))
    order by e.score desc,e.occurred_at desc,e.id
    limit v_cap+1
    ) k
    cross join lateral (select r.* from public.whimwren_context_events r
      where r.id=k.id and r.user_id=v_binding.user_id offset 0) x
  ), matches as ($n$),
      -- 4. The full records of the capped candidates.
      ($o$    from (select * from record_matches order by score desc,updated_at desc,id limit v_cap) m
$o$,
       $n$    from (select r.*,k.score,k.record_scope,k.fence
      from (select * from record_matches order by score desc,updated_at desc,id limit v_cap) k
      cross join lateral (select y.* from public.whimwren_memories y
        where y.id=k.id and y.user_id=v_binding.user_id offset 0) r) m
$n$)
    ) as t(old_text, new_text)
  loop
    found_count := (length(body) - length(replace(body, item.old_text, ''))) / length(item.old_text);
    if found_count <> 1 then
      raise exception 'search_context_text_first_definition_mismatch: % occurrence(s), expected 1 of %',
        found_count, left(item.old_text, 80);
    end if;
    body := replace(body, item.old_text, item.new_text);
  end loop;
  execute body;
end $migration$;
