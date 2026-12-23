-- Keep the search texts warm (Task 804b6c51).
--
-- After a few idle minutes the first search reads slowly: the stored texts were
-- paged out. A job reads every one a search scans every two minutes.
-- Checkpoint texts are only searched with history and are not kept warm. No
-- data, search function or index changes.

create or replace function whimwren_private.search_text_keep_warm_v1()
returns bigint language sql
set search_path='' set max_parallel_workers_per_gather='0' as $$
  -- || '' reads a long text in full; its length alone would not touch it.
  select coalesce(sum(octet_length(st.text_lc||'')),0)::bigint
  from whimwren_private.search_text_v1 st where st.source<>'checkpoint'
$$;
revoke all on function whimwren_private.search_text_keep_warm_v1()
  from public,anon,authenticated,service_role;

-- Some installations have no pg_cron. A run over the timeout only skips one
-- round.
do $cron$
begin
  if to_regprocedure('cron.schedule(text,text,text)') is not null then
    perform cron.schedule('whimwren-search-text-keep-warm','*/2 * * * *',
      $command$set local statement_timeout='3s'; select whimwren_private.search_text_keep_warm_v1()$command$);
  end if;
end $cron$;
