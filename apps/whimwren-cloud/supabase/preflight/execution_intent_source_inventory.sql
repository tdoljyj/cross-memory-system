-- READ ONLY. Every task carrying an execution intent, the pointer it registered and what its source_id resolves to
-- (20261226040000). Run against the exact production target before that migration and retain the result as private
-- review evidence: for each row with pointer_matches=false, compare the completion criteria with what was
-- registered, because a change made before the migration cannot be detected afterwards. This statement performs no
-- writes, uses no function the migration adds and returns one row per task, in a fixed order.
with recursive tasks as (
  select m.user_id, m.id as task_id, m.canonical_scope as task_scope, m.lifecycle_status as task_lifecycle, m.title,
    m.type_fields->'execution_intent'->>'id' as intent_id,
    m.type_fields->'execution_intent'->>'source_id' as source_id,
    m.type_fields->'execution_intent'->>'source_version' as source_version,
    m.type_fields->'execution_intent'->>'source_scope' as source_scope
  from public.whimwren_memories m
  where m.record_type='task' and m.record_schema_version is not null and m.type_fields ? 'execution_intent'
), chain(task_id, user_id, id) as (
  select t.task_id, t.user_id, s.id from tasks t
    join public.whimwren_memories s on s.user_id=t.user_id and s.id::text=t.source_id
  union
  select c.task_id, c.user_id, s.id from chain c
    join public.whimwren_memories o on o.user_id=c.user_id and o.id=c.id and o.lifecycle_status='superseded'
    join public.whimwren_memories s on s.user_id=c.user_id and s.record_type='decision'
      and exists(select 1 from jsonb_array_elements_text(case when jsonb_typeof(s.relations->'supersedes')='array'
        then s.relations->'supersedes' else '[]'::jsonb end) e(id) where lower(e.id)=c.id::text)
), resolved as (
  select distinct on (c.task_id) c.task_id, s.id, s.version, s.canonical_scope, s.lifecycle_status, s.authority,
    s.type_fields
  from chain c join public.whimwren_memories s on s.user_id=c.user_id and s.id=c.id
  where s.lifecycle_status is distinct from 'superseded'
  order by c.task_id, s.id
)
select t.user_id, t.task_id, t.task_scope, t.task_lifecycle, t.title, t.intent_id,
  t.source_id, t.source_version, t.source_scope,
  r.id::text as resolved_source_id, r.version::int as current_version, r.canonical_scope as current_scope,
  r.lifecycle_status as current_lifecycle, r.authority as current_authority,
  i.completion_criteria,
  case when r.id is null then 'source_not_found'
    when r.lifecycle_status is distinct from 'active' then 'source_not_active'
    when i.completion_criteria is null then 'intent_not_registered'
    else 'resolved' end as resolution,
  coalesce(r.id::text=t.source_id and r.version::text=t.source_version and r.canonical_scope=t.source_scope, false)
    as pointer_matches
from tasks t
left join resolved r on r.task_id=t.task_id
left join lateral (
  select e->>'completion_criteria' as completion_criteria
  from jsonb_array_elements(case when jsonb_typeof(r.type_fields->'execution_intents')='array'
    then r.type_fields->'execution_intents' else '[]'::jsonb end) e
  where e->>'id'=t.intent_id and nullif(btrim(e->>'completion_criteria'),'') is not null
  limit 1
) i on true
order by t.user_id, t.task_id;
