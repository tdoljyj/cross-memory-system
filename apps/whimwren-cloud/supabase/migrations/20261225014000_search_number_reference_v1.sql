-- search_context: which numbers a short number in the query means (Task f8e2fc28).
-- "PR #584" also found "outer584", "795.584" and "584 lines added".
--
-- 1. A number written with # in the query is a reference. It matches #584,
--    PR584, PR 584, pull/584 and issue 584, and no other number.
-- 2. Without #, a number no longer matches one side of a decimal (795.584),
--    unless the query holds it as part of a decimal or a version itself.
-- Everything else keeps the rule of 20261224224000: any word may touch the
-- number, and the day and the hour of a timestamp are whole numbers.

-- The pattern a term of this query must match; null for a term matched as plain text.
create function whimwren_private.search_query_number_pattern_v1(p_term text, p_query text)
returns text language sql immutable parallel safe set search_path to '' as $function$
  select case
    when p_term !~ '^[0-9]{1,6}$' then whimwren_private.search_number_pattern_v1(p_term)
    when p_query ~ ('#'||p_term||'([^0-9a-z]|$)') then
      '(#|(^|[^0-9a-z])(prs?|pulls?|pull requests?|issues?)[ /:_-]{0,2})'||p_term||'(?![0-9a-z]|[.][0-9])'
    when p_query ~ ('[0-9][.]'||p_term||'([^0-9]|$)|(^|[^0-9])'||p_term||'[.][0-9]') then
      whimwren_private.search_number_pattern_v1(p_term)
    else '(^|[^0-9a-z])[a-z]*(?<![0-9][.])'||p_term||'(?![.][0-9])([a-z]*([^0-9a-z]|$)|t[0-9]{2}:)'
      ||case when char_length(p_term)=2 then '|[0-9]t'||p_term||':' else '' end
  end
$function$;

create function whimwren_private.search_query_term_hit_v1(p_hay_lc text, p_term text, p_query text)
returns boolean language plpgsql immutable parallel safe set search_path to '' as $function$
begin
  if strpos(p_hay_lc,p_term)=0 then return false; end if;
  if p_term !~ '^[a-z]*[0-9._-]+$' then return true; end if;
  return coalesce(p_hay_lc ~ whimwren_private.search_query_number_pattern_v1(p_term,p_query),true);
end $function$;

-- The whole query, with the same rules for a short number at either end.
create or replace function whimwren_private.search_phrase_hit_v1(p_hay_lc text, p_query text)
returns boolean language plpgsql immutable parallel safe set search_path to '' as $function$
declare v_head boolean; v_tail boolean;
begin
  if strpos(p_hay_lc,p_query)=0 then return false; end if;
  v_head:=p_query ~ '^[0-9]{1,6}([^0-9a-z]|$)';
  v_tail:=p_query ~ '(^|[^0-9a-z])[0-9]{1,6}$';
  if not v_head and not v_tail then return true; end if;
  return p_hay_lc ~ (case when not v_head then '' when p_query ~ '^[0-9]{2}:' then '((^|[^0-9a-z])[a-z]*|[0-9]t)'
      else '(^|[^0-9a-z])[a-z]*' end
    ||case when v_head and p_query !~ '^[0-9]+[.][0-9]' then '(?<![0-9][.])' else '' end
    ||regexp_replace(p_query,'([][\\.^$*+?(){}|])','\\\1','g')
    ||case when v_tail and p_query !~ '[0-9][.][0-9]+$' then '(?![.][0-9])' else '' end
    ||case when p_query ~ '#[0-9]{1,6}$' then '(?![0-9a-z])'
        when v_tail then '([a-z]*([^0-9a-z]|$)|t[0-9]{2}:)' else '' end);
end $function$;

-- Unchanged but for the check of a number, which now sees the query.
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
      and not whimwren_private.search_query_term_hit_v1(v_hay,v_term,p_query) then
      v_hit:=v_hit-1; v_miss:=v_miss+1;
      if v_miss>v_max_miss then return -v_seen; end if;
    end if;
  end loop;
  return least(round(v_hit::numeric/v_n,4),0.9999);
end $function$;

-- Unchanged but for the same check.
create or replace function whimwren_private.search_snippets_v1(p_text text, p_query text, p_terms text[], p_skip integer)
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
    elsif not whimwren_private.search_query_term_hit_v1(v_lc,v_needle,p_query) then continue;
    end if;
    v_pos:=coalesce(nullif(regexp_instr(v_lc,whimwren_private.search_query_number_pattern_v1(v_needle,p_query)),0),strpos(v_lc,v_needle));
    v_from:=greatest(v_pos-60,1);
    if v_last is not null and abs(v_from-v_last)<200 then continue; end if;
    v_out:=v_out||jsonb_build_array(substr(v_rest,v_from,200));
    v_last:=v_from;
    exit when jsonb_array_length(v_out)>=2;
  end loop;
  return v_out;
end $function$;

revoke all on function whimwren_private.search_query_number_pattern_v1(text,text) from public,anon,authenticated,service_role;
revoke all on function whimwren_private.search_query_term_hit_v1(text,text,text) from public,anon,authenticated,service_role;
