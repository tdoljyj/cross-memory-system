-- clued-release: breaking search_text_v1 becomes a partitioned table under the same name, columns and key; no Worker reads it directly.
-- The first search after the database was idle reads every page of the stored texts one by one
-- (Task 804b6c51). The texts are partitioned by source, so a default search reads the record
-- partition and, by key, only the events that have a valid carrier; the record partition is read in
-- parallel. Scopes, eligibility, currentness, order, paging, caps, ID lookup and the low-confidence
-- records are unchanged.
set local lock_timeout='5s';

create table whimwren_private.search_text_parts_v1 (
  user_id uuid not null,
  source text not null constraint search_text_v1_source_check check (source in ('record','checkpoint','event')),
  source_id text not null,
  text_lc text not null,
  constraint search_text_parts_v1_pkey primary key (user_id,source,source_id)
) partition by list (source);
create table whimwren_private.search_text_record_part_v1
  partition of whimwren_private.search_text_parts_v1 for values in ('record');
create table whimwren_private.search_text_checkpoint_part_v1
  partition of whimwren_private.search_text_parts_v1 for values in ('checkpoint');
create table whimwren_private.search_text_event_part_v1
  partition of whimwren_private.search_text_parts_v1 for values in ('event');
alter table whimwren_private.search_text_parts_v1 enable row level security;
alter table whimwren_private.search_text_record_part_v1 enable row level security;
alter table whimwren_private.search_text_checkpoint_part_v1 enable row level security;
alter table whimwren_private.search_text_event_part_v1 enable row level security;
revoke all on table whimwren_private.search_text_parts_v1,whimwren_private.search_text_record_part_v1,
  whimwren_private.search_text_checkpoint_part_v1,whimwren_private.search_text_event_part_v1
  from public,anon,authenticated,service_role;

-- Read the texts once before the lock, so the copy under it reads warm pages.
do $$ begin perform sum(length(text_lc)) from whimwren_private.search_text_v1; end $$;

-- This lock stops writes and lets searches go on.
do $$
declare n int:=0;
begin
  loop
    n:=n+1;
    begin
      lock table whimwren_private.search_text_v1 in share row exclusive mode;
      exit;
    exception when lock_not_available or deadlock_detected then
      if n>=5 then raise; end if;
    end;
    perform pg_sleep(2);
  end loop;
end $$;

insert into whimwren_private.search_text_parts_v1(user_id,source,source_id,text_lc)
  select user_id,source,source_id,text_lc from whimwren_private.search_text_v1
  order by source,user_id,source_id;
-- The rename expand (20261217000000) left a view under the old name on this table. It goes with the
-- old table and comes back on the new one below, with the same definition and no grants.
drop view if exists clued_private.search_text_v1;
drop table whimwren_private.search_text_v1;
alter table whimwren_private.search_text_parts_v1 rename to search_text_v1;
alter table whimwren_private.search_text_v1
  rename constraint search_text_parts_v1_pkey to search_text_v1_pkey;
create view clued_private.search_text_v1 with (security_invoker=true) as
  select user_id,source,source_id,text_lc from whimwren_private.search_text_v1;
revoke all on table clued_private.search_text_v1 from public,anon,authenticated,service_role;
analyze whimwren_private.search_text_v1;

alter function whimwren_private.search_min_score_v1(text[]) parallel safe;
alter function whimwren_private.search_score_lc_v1(text,text,text[]) parallel safe;

-- The record candidates of one account: a parallel scan of the record texts, then the hit records by
-- key. A record below the threshold that holds a probe term comes back with its ID and negative score
-- only (the mask of the terms seen, for low_confidence); its row is not read. A record found by its ID
-- scores 2, with or without a probe term in its text. It stays parallel unsafe; its caller runs it from a statement that is not itself parallel.
-- Planned for the account asked about, on every call: the plan PostgreSQL may keep from the sixth call
-- on is made for an average account, and for a large one beside a small one it reads by the key.
-- parallel_setup_cost decides which accounts start worker processes. Estimated costs with
-- random_page_cost 1.1, effective_cache_size 384MB and parallel_tuple_cost 0:
--   5600 records: one process 16403, parallel 15529 + setup cost; parallel up to a setup cost of 852.
--   4 records: one process 15.17, parallel 14.65 + setup cost; parallel only at a setup cost of 0.
-- 400 is near the middle of that range. Accounts below about 2500 records stay in one process.
create function whimwren_private.search_record_hits_v1(
  p_user_id uuid,p_query_lc text,p_terms text[],p_probes text[],p_min_score numeric,p_id_prefix text)
returns table(id uuid,user_id uuid,updated_at timestamptz,canonical_scope text,project_id uuid,
  scope text,archived_at timestamptz,merged_into_record_id uuid,status text,lifecycle_status text,score numeric)
language plpgsql stable
set search_path='' set max_parallel_workers_per_gather='2'
set parallel_setup_cost='400' set parallel_tuple_cost='0'
set min_parallel_table_scan_size='0' set enable_hashjoin='off' set enable_mergejoin='off'
set plan_cache_mode='force_custom_plan'
as $fn$
#variable_conflict use_column
declare
  -- "contains one of the probes" as a plain expression. A subquery over the row's text would be
  -- correlated, which PostgreSQL evaluates in the leader only; this is evaluated by the process that
  -- scans the row, which then also fetches a long text stored out of line.
  v_patterns text[]:=array(select '%'||replace(replace(replace(q.term,'\','\\'),'%','\%'),'_','\_')||'%'
    from unnest(p_probes) q(term));
begin
  return query
  select h.rid,m.user_id,m.updated_at,m.canonical_scope,m.project_id,m.scope,m.archived_at,
    m.merged_into_record_id,m.status,m.lifecycle_status,h.score
  from (
    select st.source_id::uuid rid,
      case when p_id_prefix is not null and starts_with(st.source_id,p_id_prefix) then 2
        when st.text_lc like any(v_patterns)
        then whimwren_private.search_score_lc_v1(st.text_lc,p_query_lc,p_terms) else 0 end score
    from whimwren_private.search_text_v1 st
    where st.user_id=p_user_id and st.source='record'
    offset 0) h
  left join lateral (select r.user_id,r.updated_at,r.canonical_scope,r.project_id,r.scope,r.archived_at,
      r.merged_into_record_id,r.status,r.lifecycle_status
    from public.whimwren_memories r
    where h.score>=p_min_score and r.id=h.rid and r.user_id=p_user_id offset 0) m on true
  where h.score<0 or m.user_id is not null;
end $fn$;
revoke all on function whimwren_private.search_record_hits_v1(uuid,text,text[],text[],numeric,text)
  from public,anon,authenticated,service_role;

-- The search body is rewritten in place from the deployed one, so every later patch of it stays.
-- Production bodies may carry CRLF line breaks; the anchor is compared in LF and must occur once.
create function pg_temp.search_parts_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
declare
  body text:=replace(pg_get_functiondef(sig::regprocedure),E'\r\n',E'\n');
  old_text text:=replace(anchor,E'\r\n',E'\n');
  found_count int;
begin
  found_count:=(length(body)-length(replace(body,old_text,'')))/length(old_text);
  if found_count<>1 then
    raise exception 'search_text_partition_anchor_mismatch: % occurrence(s), expected 1 of %',
      found_count,left(old_text,80); end if;
  execute replace(body,old_text,replace(replacement,E'\r\n',E'\n'));
end $$;

-- Candidates: checkpoints and events only with history, else only the events with a valid carrier,
-- by key (the later predicate still checks both); records from the function above, called once for
-- both the matches and the low-confidence records.
select pg_temp.search_parts_patch('public.whimwren_mcp_search_context(text,jsonb)',
$a$      from whimwren_private.search_text_v1 st
      cross join lateral (select st.text_lc||'' hay offset 0) t
      where st.user_id=v_binding.user_id and (v_include_history or st.source<>'checkpoint')
      offset 0) h
    where h.score<>0
  ), text_hits as materialized (
    select source,source_id,score from text_scan where score>=v_min_score
  ), near as (
    select array_agg(source_id::uuid) ids,array_agg((-score)::bigint) seen from text_scan where source='record' and score<0
  ), record_hits as materialized (
    select m.id,m.user_id,m.updated_at,h.score,
      coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end) record_scope
    from (select source_id::uuid id,score from text_hits where source='record' offset 0) h
    cross join lateral (select r.* from public.whimwren_memories r
      where r.id=h.id and r.user_id=v_binding.user_id offset 0) m
    where (case when$a$,
$r$      from (
        select s.source,s.source_id,s.text_lc from whimwren_private.search_text_v1 s
        where v_include_history and s.user_id=v_binding.user_id and s.source in ('checkpoint','event')
        union all
        select s.source,s.source_id,s.text_lc from whimwren_private.event_truth_carriers c
        cross join lateral (select y.source,y.source_id,y.text_lc from whimwren_private.search_text_v1 y
          where y.user_id=c.user_id and y.source='event' and y.source_id=c.event_id::text offset 0) s
        where not v_include_history and c.user_id=v_binding.user_id and c.visibility='work_log'
          and c.carrier_state in ('ACTIVE_UNSTRUCTURED','ACTIVE_TYPED')
      ) st
      cross join lateral (select st.text_lc||'' hay offset 0) t
      offset 0) h
    where h.score<>0
  ), text_hits as materialized (
    select source,source_id,score from text_scan where score>=v_min_score
  ), record_scan as materialized (
    select * from whimwren_private.search_record_hits_v1(
      v_binding.user_id,v_query_lc,v_scan_terms,v_probes,v_min_score,v_id_prefix)
  ), near as (
    select array_agg(id) ids,array_agg((-score)::bigint) seen from record_scan where score<0
  ), record_hits as materialized (
    select m.id,m.user_id,m.updated_at,m.score,
      coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end) record_scope
    from (select * from record_scan where score>=v_min_score offset 0) m
    where (case when$r$);

notify pgrst,'reload schema';
