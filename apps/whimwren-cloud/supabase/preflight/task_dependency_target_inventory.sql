-- READ ONLY. Inventory of task relations.depends_on entries on active tasks that the write guard would refuse
-- (20261001030000, 20261226030000). Run against the exact production target and retain the result as private
-- review evidence. This statement performs no writes and returns one row per bad entry, in a fixed order.
-- Another user's record and a missing id both read as target_not_found.
-- Not listed: a target that one connection cannot read, because that differs from connection to connection.
select m.user_id, m.id as task_id, m.canonical_scope, m.title, d.entry, d.problem,
  case d.problem
    when 'not_a_task' then 'move_to_relations_related'
    when 'not_array' then 'rewrite_as_uuid_array_or_remove'
    else 'remove_from_depends_on' end as proposed_fix
from public.whimwren_memories m
cross join lateral (
  select null::int as position, m.relations->'depends_on' as entry, 'not_array' as problem
  where jsonb_typeof(m.relations->'depends_on')<>'array'
  union all
  select e.n::int, e.v, case
      when jsonb_typeof(e.v)<>'string' then 'not_a_uuid_string'
      when t.id is null then 'target_not_found'
      when t.id=m.id then 'self_dependency'
      else 'not_a_task' end
  from jsonb_array_elements(case when jsonb_typeof(m.relations->'depends_on')='array'
    then m.relations->'depends_on' else '[]'::jsonb end) with ordinality e(v,n)
  left join public.whimwren_memories t on t.user_id=m.user_id
    and t.record_schema_version is not null and t.id::text=lower(e.v#>>'{}')
  where jsonb_typeof(e.v)<>'string' or t.id is null or t.id=m.id or t.record_type<>'task'
) d
where m.record_type='task' and m.record_schema_version is not null
  and m.lifecycle_status='active' and m.relations ? 'depends_on'
order by m.user_id, m.id, d.position nulls first;
