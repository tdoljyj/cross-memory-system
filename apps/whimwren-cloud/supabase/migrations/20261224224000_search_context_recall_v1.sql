-- search_context recall (Task f8e2fc28). Baseline of 30 questions, 2026-12-24:
-- one answer page was 243 KB, a record ID found nothing, "PR #584" matched
-- hashes that contain 584, and 12 of 12 reworded questions answered nothing.
--
-- 1. view=summary answers each row with an excerpt and snippets instead of its
--    full text. Without view the answer stays full, so a Worker that does not
--    send view is unaffected; the Worker sends summary for MCP callers.
-- 2. A query that is a record or checkpoint ID, or its first 8 or more
--    characters, finds that row and puts it first.
-- 3. A term of 1 to 6 digits matches a whole number, not digits inside a
--    longer number or a hash. A word may touch it on either side (PR584,
--    243KB), and in a timestamp (2026-12-24T05:00) the day and the hour are
--    whole numbers. A joined number (1.2, v1.6, 2026-12-24) has no digit next
--    to it.
--    Longer digit runs (dates, short SHAs) still match as substrings.
-- 4. A first page without any match also returns low_confidence: the current
--    records nearest to the query below the threshold, as summaries. They pass
--    the same scope, status and currentness rules as a match, and their order
--    depends only on records in the searched scopes. The scan of the texts
--    stops at the first probe term, as before, and the score of a text that
--    holds one but stays below the threshold says which terms were seen until
--    then. Only when nothing matched are the 300 records with the rarest of
--    those terms read again, for all terms. A record that holds none of the
--    probes (the longest terms) is not a candidate: looking for it would slow
--    down every search.

-- The pattern a numeric term must match; null for a term matched as plain text.
create function whimwren_private.search_number_pattern_v1(p_term text)
returns text language sql immutable parallel safe set search_path to '' as $function$
  select case
    when p_term ~ '^[0-9]{1,6}$' then '(^|[^0-9a-z])[a-z]*'||p_term||'([a-z]*([^0-9a-z]|$)|t[0-9]{2}:)'
      ||case when char_length(p_term)=2 then '|[0-9]t'||p_term||':' else '' end
    when p_term ~ '^[a-z]*[0-9]+([._-][0-9]+)+$' then case when p_term ~ '^[0-9]' then '(^|[^0-9])' else '' end
      ||replace(p_term,'.','[.]')||'([^0-9]|$)'
  end
$function$;

create function whimwren_private.search_term_hit_v1(p_hay_lc text, p_term text)
returns boolean language plpgsql immutable parallel safe set search_path to '' as $function$
begin
  if strpos(p_hay_lc,p_term)=0 then return false; end if;
  if p_term !~ '^[a-z]*[0-9._-]+$' then return true; end if;
  return coalesce(p_hay_lc ~ whimwren_private.search_number_pattern_v1(p_term),true);
end $function$;

-- The whole query, with the same rule for a short number at either end.
create function whimwren_private.search_phrase_hit_v1(p_hay_lc text, p_query text)
returns boolean language plpgsql immutable parallel safe set search_path to '' as $function$
declare v_head boolean; v_tail boolean;
begin
  if strpos(p_hay_lc,p_query)=0 then return false; end if;
  v_head:=p_query ~ '^[0-9]{1,6}([^0-9a-z]|$)';
  v_tail:=p_query ~ '(^|[^0-9a-z])[0-9]{1,6}$';
  if not v_head and not v_tail then return true; end if;
  return p_hay_lc ~ (case when not v_head then '' when p_query ~ '^[0-9]{2}:' then '((^|[^0-9a-z])[a-z]*|[0-9]t)'
      else '(^|[^0-9a-z])[a-z]*' end
    ||regexp_replace(p_query,'([][\\.^$*+?(){}|])','\\\1','g')
    ||case when v_tail then '([a-z]*([^0-9a-z]|$)|t[0-9]{2}:)' else '' end);
end $function$;

-- The share of the terms a text holds, 1 for the whole query. Below the threshold
-- the answer is no score but the terms seen so far as a negative bit mask, or 0.
-- With the longest terms first, as the probes are picked, the mask of a text that
-- holds a probe is never 0: the scan gives up only after one term more than may
-- be missing, and that is the number of probes.
create or replace function whimwren_private.search_score_lc_v1(p_hay_lc text, p_query text, p_terms text[])
returns numeric language plpgsql immutable parallel safe set search_path to '' as $function$
declare v_hay text:=coalesce(p_hay_lc,''); v_hit integer:=0; v_miss integer:=0;
  v_term text; v_n integer:=coalesce(cardinality(p_terms),0); v_max_miss integer;
  v_bit bigint:=1; v_seen bigint:=0;
begin
  if strpos(v_hay,p_query)>0 and whimwren_private.search_phrase_hit_v1(v_hay,p_query) then return 1; end if;
  if v_n=0 then return 0; end if;
  v_max_miss:=v_n-ceil(v_n*whimwren_private.search_min_score_v1(p_terms))::integer;
  -- Plain substrings first: a text that lacks too many of them needs no number check.
  foreach v_term in array p_terms loop
    if strpos(v_hay,v_term)>0 then v_hit:=v_hit+1; v_seen:=v_seen|v_bit;
    else
      v_miss:=v_miss+1;
      if v_miss>v_max_miss then return -v_seen; end if;
    end if;
    v_bit:=v_bit<<1;
  end loop;
  foreach v_term in array p_terms loop
    if v_term ~ '^[a-z]*[0-9._-]+$' and strpos(v_hay,v_term)>0
      and not whimwren_private.search_term_hit_v1(v_hay,v_term) then
      v_hit:=v_hit-1; v_miss:=v_miss+1;
      if v_miss>v_max_miss then return -v_seen; end if;
    end if;
  end loop;
  return least(round(v_hit::numeric/v_n,4),0.9999);
end $function$;

-- Up to two 200-character windows of a text around the query or its terms,
-- outside the first p_skip characters (the excerpt already shows those).
create function whimwren_private.search_snippets_v1(p_text text, p_query text, p_terms text[], p_skip integer)
returns jsonb language plpgsql immutable parallel safe set search_path to '' as $function$
declare v_rest text:=substr(coalesce(p_text,''),p_skip+1); v_lc text; v_needle text; v_pos integer;
  v_from integer; v_last integer:=null; v_out jsonb:='[]'::jsonb;
begin
  if v_rest='' then return v_out; end if;
  v_lc:=lower(v_rest);
  for v_needle in select n from (select p_query n,0 o,0 l
      union all select t,1,-char_length(t) from unnest(p_terms) t) q order by o,l,n loop
    if v_needle=p_query then
      if not whimwren_private.search_phrase_hit_v1(v_lc,v_needle) then continue; end if;
    elsif not whimwren_private.search_term_hit_v1(v_lc,v_needle) then continue;
    end if;
    v_pos:=coalesce(nullif(regexp_instr(v_lc,whimwren_private.search_number_pattern_v1(v_needle)),0),strpos(v_lc,v_needle));
    v_from:=greatest(v_pos-60,1);
    if v_last is not null and abs(v_from-v_last)<200 then continue; end if;
    v_out:=v_out||jsonb_build_array(substr(v_rest,v_from,200));
    v_last:=v_from;
    exit when jsonb_array_length(v_out)>=2;
  end loop;
  return v_out;
end $function$;

-- A result row without its full text. It is built from the row the caller
-- would get in full, so it never shows more than that row does.
create function whimwren_private.search_row_summary_v1(p_row jsonb, p_query text, p_terms text[])
returns jsonb language plpgsql immutable parallel safe set search_path to '' as $function$
declare v_text text;
begin
  v_text:=case p_row->>'kind'
    when 'record' then concat_ws(E'\n',p_row->>'content',nullif(p_row->'type_fields','{}'::jsonb)::text)
    when 'checkpoint' then concat_ws(E'\n',p_row->>'summary',p_row->>'next_action',(p_row->'snapshot')::text)
    else (p_row->'payload')::text end;
  return (p_row-array['content','type_fields','summary','next_action','snapshot','coverage','payload'])
    ||jsonb_build_object('excerpt',left(v_text,240),
      'snippets',whimwren_private.search_snippets_v1(v_text,p_query,p_terms,240),
      'text_chars',coalesce(char_length(v_text),0));
end $function$;

revoke all on function whimwren_private.search_number_pattern_v1(text) from public,anon,authenticated,service_role;
revoke all on function whimwren_private.search_term_hit_v1(text,text) from public,anon,authenticated,service_role;
revoke all on function whimwren_private.search_phrase_hit_v1(text,text) from public,anon,authenticated,service_role;
revoke all on function whimwren_private.search_snippets_v1(text,text,text[],integer) from public,anon,authenticated,service_role;
revoke all on function whimwren_private.search_row_summary_v1(jsonb,text,text[]) from public,anon,authenticated,service_role;

do $migration$
declare
  body text := pg_catalog.pg_get_functiondef('public.whimwren_mcp_search_context(text,jsonb)'::regprocedure);
  item record;
  found_count integer;
begin
  for item in
    select * from (values
      ($o$  v_capped boolean:=false; v_cursor_limit boolean:=false;
begin$o$,
       $n$  v_capped boolean:=false; v_cursor_limit boolean:=false;
  v_view text:=coalesce(nullif(p_input->>'view',''),'full');
  v_id_prefix text; v_low_confidence jsonb:='[]'::jsonb;
  v_near_ids uuid[]; v_near_seen bigint[]; v_scan_terms text[];
begin$n$),
      ($o$  v_include_history:=whimwren_private.search_bool_input_v1(p_input->'include_history');$o$,
       $n$  if v_view not in ('summary','full') then raise exception 'invalid_search_view' using errcode='22023'; end if;
  v_include_history:=whimwren_private.search_bool_input_v1(p_input->'include_history');$n$),
      ($o$  v_terms:=whimwren_private.search_terms_v1(v_query);
$o$,
       $n$  v_terms:=whimwren_private.search_terms_v1(v_query);
  if v_query_lc ~ '^[0-9a-f]{8}(-[0-9a-f-]{0,27})?$' then v_id_prefix:=v_query_lc; end if;
  v_scan_terms:=array(select q.t from unnest(v_terms) q(t) order by char_length(q.t) desc,q.t);
$n$),
      -- A row found by its ID scores 2, above every text match; the answer shows 1.
      -- A checkpoint found that way also comes before the records.
      -- A text that holds a probe term but is no match stays in text_scan for low_confidence:
      -- its score is the negative mask of the terms seen.
      ($o$  with text_hits as materialized (
    -- The one scan of the stored texts. text_lc||'' reads a long text once.
    select h.source,h.source_id,h.score from (
      select st.source,st.source_id,
        case when exists(select 1 from unnest(v_probes) q(term) where strpos(t.hay,q.term)>0)
          then whimwren_private.search_score_lc_v1(t.hay,v_query_lc,v_terms) else 0 end score$o$,
       $n$  with text_scan as materialized (
    -- The one scan of the stored texts. text_lc||'' reads a long text once.
    select h.source,h.source_id,h.score from (
      select st.source,st.source_id,
        case when v_id_prefix is not null and st.source<>'event' and starts_with(st.source_id,v_id_prefix) then 2
          when exists(select 1 from unnest(v_probes) q(term) where strpos(t.hay,q.term)>0)
          then whimwren_private.search_score_lc_v1(t.hay,v_query_lc,v_scan_terms) else 0 end score$n$),
      ($o$    where h.score>=v_min_score
  ), record_hits$o$,
       $n$    where h.score<>0
  ), text_hits as materialized (
    select source,source_id,score from text_scan where score>=v_min_score
  ), near as (
    select array_agg(source_id::uuid) ids,array_agg((-score)::bigint) seen from text_scan where source='record' and score<0
  ), record_hits$n$),
      ($o$    into v_results,v_count,v_candidate_count,v_oversize,v_capped from selected;$o$,
       $n$    ,case when not exists(select 1 from ordered) then (select ids from near) end
    ,case when not exists(select 1 from ordered) then (select seen from near) end
    into v_results,v_count,v_candidate_count,v_oversize,v_capped,v_near_ids,v_near_seen from selected;$n$),
      ($o$      'match_score',m.score)||case$o$,
       $n$      'match_score',least(m.score,1))||case when m.score>1 then '{"matched_by":"id"}'::jsonb else '{}'::jsonb end||case$n$),
      ($o$'authoritative',false,'created_at',c.created_at),
      1,c.score,$o$,
       $n$'authoritative',false,'created_at',c.created_at)
        ||case when c.score>1 then '{"matched_by":"id"}'::jsonb else '{}'::jsonb end,
      case when c.score>1 then -1 else 1 end,c.score,$n$),
      ($o$    select case when p.source_order=2 then p.row_data||jsonb_build_object('target_refs',
        whimwren_private.k_cont_visible_target_refs_v1(v_binding.user_id,v_binding.id,p.ref_scope,p.raw_refs))
      else p.row_data end row_data,$o$,
       $n$    select case when v_view='summary' then whimwren_private.search_row_summary_v1(p.row_data,v_query_lc,v_terms)
        else p.row_data end
      ||case when p.source_order=2 then jsonb_build_object('target_refs',
        whimwren_private.k_cont_visible_target_refs_v1(v_binding.user_id,v_binding.id,p.ref_scope,p.raw_refs))
      else '{}'::jsonb end row_data,$n$),
      ($o$  update public.whimwren_continuity_sessions set last_seen_at=now() where id=v_session.id;$o$,
       $n$  if v_candidate_count=0 and v_cursor=0 and not v_capped and coalesce(cardinality(v_terms),0)>1 then
    with readable as materialized (
      -- Before the weights: what this Binding cannot read must not move the order.
      select m.id,m.updated_at,x.seen,
        coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end) record_scope
      from unnest(v_near_ids,v_near_seen) x(id,seen)
      cross join lateral (select r.* from public.whimwren_memories r
        where r.id=x.id and r.user_id=v_binding.user_id offset 0) m
      where (whimwren_private.search_scope_allowed_v2(
            coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end),
            v_scope_mode,v_canonical_scope,v_read_scopes)
          or (v_scope_mode='all' and v_can_read_profile and coalesce(m.canonical_scope,case when m.project_id is not null then 'project:'||m.project_id::text else m.scope end)='profile'))
        and (v_include_history or (m.archived_at is null and m.merged_into_record_id is null
          and m.status not in ('archived','superseded','revoked','cancelled')
          and coalesce(m.lifecycle_status,'active') not in ('archived','revoked','cancelled')))
    ), seen_weights as materialized (
      -- A term that few records hold says more than one that most hold.
      select b.bit,ln(1+(select count(*) from readable)::numeric/count(*)) weight
      from generate_series(0,cardinality(v_scan_terms)-1) b(bit)
      join readable r on r.seen&(1::bigint<<b.bit)<>0 group by b.bit
    ), seen_sets as materialized (
      -- Many records share a set of terms, so each set is weighed once.
      select s.seen,coalesce((select sum(w.weight) from seen_weights w where s.seen&(1::bigint<<w.bit)<>0),0) weight
      from (select distinct seen from readable) s
    ), candidates as materialized (
      select r.id,r.updated_at,r.record_scope,h.terms
      from (select r.* from readable r join seen_sets s on s.seen=r.seen
        order by s.weight desc,r.updated_at desc,r.id limit 300) r
      cross join lateral (select st.text_lc||'' hay from whimwren_private.search_text_v1 st
        where st.user_id=v_binding.user_id and st.source='record' and st.source_id=r.id::text offset 0) t
      cross join lateral (select array(select q.term from unnest(v_terms) q(term)
        where strpos(t.hay,q.term)>0 and whimwren_private.search_term_hit_v1(t.hay,q.term)) terms offset 0) h
      where cardinality(h.terms)>=case when cardinality(v_terms)<=3 then 1 else 2 end
    ), weights as materialized (
      select q.term,ln(1+(select count(*) from candidates)::numeric/count(*)) weight
      from candidates cross join lateral unnest(candidates.terms) q(term) group by q.term
    ), scored as materialized (
      select r.id,r.updated_at,r.record_scope,cardinality(r.terms) hits,
        (select sum(w.weight) from weights w where w.term=any(r.terms)) weight
      from candidates r
    ), nearest as materialized (
      select v.*,f.fence from (select * from scored order by weight desc,updated_at desc,id) v
      cross join lateral (select whimwren_private.record_currentness_fence(v_binding.user_id,v.id,v_read_scopes) fence,
        not exists(select 1 from public.whimwren_memories successor
          where successor.user_id=v_binding.user_id and successor.supersedes_id=v.id) unsucceeded offset 0) f
      where v_include_history or (f.fence='CURRENT' and f.unsucceeded)
      order by v.weight desc,v.updated_at desc,v.id
      limit least(v_limit,10)
    ), summaries as (
      select n.weight,n.updated_at,n.id,whimwren_private.search_row_summary_v1(jsonb_build_object('kind','record','id',m.id,
        'version',m.version,'record_type',m.record_type,'scope',n.record_scope,'title',m.title,'content',m.content,
        'type_fields',m.type_fields,'status',m.status,'lifecycle_status',m.lifecycle_status,'updated_at',m.updated_at,
        'record_currentness',n.fence,'confidence','low',
        'terms_matched',n.hits,'terms_total',cardinality(v_terms)),v_query_lc,v_terms) row_data
      from nearest n join public.whimwren_memories m on m.id=n.id and m.user_id=v_binding.user_id
    ), budgeted as (
      select s.*,sum(octet_length(s.row_data::text)) over(order by s.weight desc,s.updated_at desc,s.id rows unbounded preceding) running_bytes
      from summaries s
    )
    select coalesce(jsonb_agg(row_data order by weight desc,updated_at desc,id),'[]'::jsonb)
      into v_low_confidence from budgeted where running_bytes<=v_budget;
  end if;
  update public.whimwren_continuity_sessions set last_seen_at=now() where id=v_session.id;$n$),
      ($o$    'empty_result_hint',case when v_count=0 then 'No match$o$,
       $n$    'view',v_view,'low_confidence',v_low_confidence,
    'empty_result_hint',case when v_count=0 and v_low_confidence<>'[]'::jsonb then 'Nothing matched. low_confidence lists the nearest records below the match threshold: they may be unrelated, so read one in full before relying on it. No match is not evidence that no such record exists; try other terms, scope=all, or include_history.'
      when v_count=0 then 'No match$n$)
    ) as t(old_text, new_text)
  loop
    found_count := (length(body) - length(replace(body, item.old_text, ''))) / length(item.old_text);
    if found_count <> 1 then
      raise exception 'search_context_recall_definition_mismatch: % occurrence(s), expected 1 of %',
        found_count, left(item.old_text, 80);
    end if;
    body := replace(body, item.old_text, item.new_text);
  end loop;
  execute body;
end $migration$;
