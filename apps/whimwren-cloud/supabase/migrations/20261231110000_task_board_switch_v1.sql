-- New task board, step 3 (Task 4a303e9d, PLAN-503ec706-step3 §7): the signed-in Owner moves one project from the board
-- kept as text to the board_* task fields and back. Follows the claim-needs-occupancy migration
-- (20261231100000): a task state has a kind only while the switch is on, so kinds are read after it is turned on.
--
-- Lock order: the board row, then the user's work claim lock. An accepted run writes one audit receipt, which is also
-- what a replay of its idempotency_key answers from; a refused run and a dry run leave nothing behind.
set local lock_timeout='5s';

alter table whimwren_private.task_occupancies_v1 drop constraint task_occupancies_v1_end_reason_check;
alter table whimwren_private.task_occupancies_v1 add constraint task_occupancies_v1_end_reason_check
  check (end_reason in ('expired','unconfirmed','released','task_closed','transferred','switched_off'));

-- State, level and section of every task of a project, keyed by task id.
create function whimwren_private.task_board_switch_states_v1(p_owner uuid,p_project uuid)
returns jsonb language sql volatile set search_path='' as $$
  select coalesce(jsonb_object_agg(s.id::text,jsonb_build_object('title',s.title,'completed',s.completed,'state',s.state,
    'level',case when s.own_level between 0 and 3 then 'P'||s.own_level end,'section',s.section_key,
    'blocked',s.blocked_by is not null,'kind',s.kind)),'{}'::jsonb)
  from whimwren_private.board_states_v1(p_owner,p_project) s
$$;

-- One task change through the ordinary record write, as the Owner's own explicit act.
create function whimwren_private.task_board_switch_write_v1(p_owner uuid,p_task uuid,p_fields jsonb,p_depends jsonb)
returns jsonb language plpgsql volatile set search_path='' as $$
declare m public.whimwren_memories; v_input jsonb;
begin
  select x.* into m from public.whimwren_memories x where x.id=p_task and x.user_id=p_owner for update;
  v_input:=jsonb_build_object('operation','update','id',m.id,'scope',m.canonical_scope,'record_type','task',
    'record_schema_version',m.record_schema_version,'base_version',m.version,
    'lifecycle_status',coalesce(m.lifecycle_status,'active'),'authority','user_explicit',
    'confidence_reason',coalesce(nullif(m.confidence_reason,''),'Owner switched the task board'),
    'idempotency_key','board-switch:'||pg_catalog.gen_random_uuid(),
    'mutation',jsonb_build_object('type_fields',p_fields)
      ||case when p_depends is null then '{}'::jsonb
        else jsonb_build_object('relations',jsonb_build_object('depends_on',p_depends)) end);
  return whimwren_private.record_mutation_with_terminal_guard(p_owner,null,v_input,whimwren_private.m1_sha256(v_input));
end $$;

-- The text board into task fields. Returns {problems,occupancies_added,claims_without_session,updated,written}. The
-- caller rolls everything back when there is a problem, so this goes on past one and lists them all.
create function whimwren_private.task_board_switch_to_new_v1(p_owner uuid,p_project uuid,p_version integer)
returns jsonb language plpgsql volatile set search_path='' as $$
declare
  v_problems jsonb:='[]'::jsonb;
  v_winner jsonb:='{}'::jsonb;
  v_written jsonb:='{}'::jsonb;
  v_without jsonb:='[]'::jsonb;
  v_tasks jsonb; v_kinds jsonb;
  l record; t record; c record;
  v_short text; v_ids uuid[]; v_row integer;
  v_now text; v_held text; v_reason jsonb; v_fields jsonb; v_old jsonb; v_depends jsonb; v_new_depends jsonb; v_external boolean;
  v_all boolean; v_unmet boolean; v_answer jsonb;
  v_updated integer:=0; v_added integer:=0;
begin
  v_tasks:=whimwren_private.task_board_switch_states_v1(p_owner,p_project);
  if not exists(select 1 from whimwren_private.project_board_sections_v1 s where s.project_id=p_project
      and s.section_key in ('queue','later','tool_backlog')) then
    v_problems:=v_problems||jsonb_build_object('kind','no_task_sections');
  end if;

  for l in select x.section_key,x.cell,x.n from whimwren_private.board_lines_v1(p_project) x order by x.section_rank,x.n loop
    v_row:=pg_catalog.substring(l.cell[2],'[0-9]{1,9}')::integer;
    if cardinality(l.cell)<>8 then
      v_problems:=v_problems||jsonb_build_object('section_key',l.section_key,'row',v_row,'kind','columns',
        'text',pg_catalog.array_to_string(l.cell,'|'));
      continue;
    end if;
    if btrim(l.cell[3])<>'' and l.cell[3] !~ '(🔴|🟠|🟡|🔵)' then
      v_problems:=v_problems||jsonb_build_object('section_key',l.section_key,'row',v_row,'kind','level_unknown',
        'text',btrim(l.cell[3]));
    end if;
    if l.cell[7] !~ '(?<![0-9a-f])[0-9a-f]{8}(?![0-9a-f])' then
      v_problems:=v_problems||jsonb_build_object('section_key',l.section_key,'row',v_row,'kind','no_task',
        'text',btrim(l.cell[4]));
    end if;
    for v_short in select r.m[1] from pg_catalog.regexp_matches(l.cell[7],
        '(?<![0-9a-f])[0-9a-f]{8}(?![0-9a-f])','g') r(m) loop
      select coalesce(pg_catalog.array_agg(k.key::uuid),'{}') into v_ids from jsonb_object_keys(v_tasks) k(key)
        where left(k.key,8)=v_short;
      if cardinality(v_ids)>1 then
        v_problems:=v_problems||jsonb_build_object('section_key',l.section_key,'row',v_row,'kind','task_ambiguous',
          'text',v_short);
      elsif cardinality(v_ids)=1 then
        -- The first row that names a task is the one the old board reads.
        if not v_winner ? v_ids[1]::text then
          v_winner:=v_winner||jsonb_build_object(v_ids[1]::text,jsonb_build_object('section_key',l.section_key,
            'level',btrim(l.cell[3]),'now',btrim(l.cell[6])));
        end if;
      -- A closed task of this project is still a row that was understood.
      elsif not exists(select 1 from public.whimwren_memories m where m.user_id=p_owner and m.record_type='task'
          and left(m.id::text,8)=v_short and (m.project_id=p_project or m.project_id in
            (select v.source_project_id from public.whimwren_project_resolution_v2 v
              where v.user_id=p_owner and v.effective_project_id=p_project))) then
        v_problems:=v_problems||jsonb_build_object('section_key',l.section_key,'row',v_row,'kind','task_not_found',
          'text',v_short);
      end if;
    end loop;
  end loop;

  for t in select k.key::uuid as id,k.value as before from jsonb_each(v_tasks) k
      where not (k.value->>'completed')::boolean order by k.key loop
    select jsonb_build_object('type_fields',m.type_fields,'depends_on',
        case when jsonb_typeof(m.relations->'depends_on')='array' then m.relations->'depends_on' else '[]'::jsonb end)
      into v_old from public.whimwren_memories m where m.id=t.id and m.user_id=p_owner;
    v_depends:=v_old->'depends_on'; v_new_depends:=v_depends; v_external:=false;
    v_fields:=jsonb_build_object('board_level',null,'board_lane',null,'board_pause',null,'board_waiting',null,
      'board_progress',null);
    if v_winner ? t.id::text then
      v_now:=v_winner->t.id::text->>'now';
      v_fields:=v_fields||jsonb_build_object(
        'board_level',case when v_winner->t.id::text->>'level' like '%🔴%' then 'P0'
          when v_winner->t.id::text->>'level' like '%🟠%' then 'P1'
          when v_winner->t.id::text->>'level' like '%🟡%' then 'P2'
          when v_winner->t.id::text->>'level' like '%🔵%' then 'P3' end,
        'board_lane',case v_winner->t.id::text->>'section_key' when 'queue' then 'queue' when 'later' then 'later'
          else 'tool' end,
        'board_progress',nullif(pg_catalog.regexp_replace(v_now,'^▶️ 占住：[^；]*(；|$)',''),''));
      -- A stop the task already carries, as switching back wrote it: it stays as it is, and only what follows is how
      -- far the work got. Read as one text, a task named in the progress would pass for a prerequisite.
      v_reason:=v_old->'type_fields'->case when v_now like '⏸%' then 'board_pause' else 'board_waiting' end;
      v_held:=pg_catalog.regexp_replace(pg_catalog.replace(btrim(v_reason->>'note',E' \t\r\n'),'|','／'),E'[\r\n]+',' ','g');
      if v_now like '⏸%' then
        v_held:=case when v_held like '⏸%' then v_held else btrim('⏸️ '||v_held) end;
      elsif v_now like '🙋%' and v_reason->>'on'='owner' then
        v_held:=case when v_held like '🙋%' then v_held else btrim('🙋 '||v_held) end;
      elsif v_now like any(array['⛔%','📏%','🔔%']) and v_reason->>'on'='external' then
        v_held:=case when v_held like any(array['⛔%','📏%','🔔%']) then v_held else btrim('⛔ '||v_held) end;
      else
        v_held:=null;
      end if;
      if v_now=v_held or pg_catalog.starts_with(v_now,v_held||'；') then
        v_fields:=v_fields||jsonb_build_object(case when v_now like '⏸%' then 'board_pause' else 'board_waiting' end,v_reason);
        -- The cell names the pause only: what else the task waits for is still there when the pause is lifted.
        if v_now like '⏸%' then
          v_fields:=v_fields||jsonb_build_object('board_waiting',v_old->'type_fields'->'board_waiting');
        end if;
        if v_now<>v_held then
          v_fields:=v_fields||jsonb_build_object('board_progress',
            nullif(btrim(pg_catalog.substr(v_now,pg_catalog.length(v_held)+2)),''));
        end if;
      elsif v_now like '⏸%' then
        v_fields:=v_fields||jsonb_build_object('board_pause',jsonb_build_object('note',v_now));
      elsif v_now like '🙋%' then
        v_fields:=v_fields||jsonb_build_object('board_waiting',jsonb_build_object('on','owner','note',v_now));
      elsif v_now like any(array['⛔%','📏%','🔔%']) then
        -- A prerequisite named by the short id of a task of this project becomes depends_on; anything else, and a
        -- wait whose named prerequisites are all done, stays an external wait.
        v_all:=false; v_unmet:=false;
        for v_short in select r.m[1] from pg_catalog.regexp_matches(v_now,
            '(?<![0-9a-f])[0-9a-f]{8}(?![0-9a-f])','g') r(m) loop
          if v_short=left(t.id::text,8) then continue; end if;
          select coalesce(pg_catalog.array_agg(k.key::uuid),'{}') into v_ids from jsonb_object_keys(v_tasks) k(key)
            where left(k.key,8)=v_short;
          if cardinality(v_ids)<>1 then v_external:=true; continue; end if;
          v_all:=true;
          if not (v_tasks->v_ids[1]::text->>'completed')::boolean then v_unmet:=true; end if;
          if not v_new_depends ? v_ids[1]::text then v_new_depends:=v_new_depends||to_jsonb(v_ids[1]::text); end if;
        end loop;
        if v_external or not v_all or not v_unmet or v_now not like '⛔%' then
          v_fields:=v_fields||jsonb_build_object('board_waiting',jsonb_build_object('on','external','note',v_now));
        end if;
      end if;
    end if;
    -- Only what differs: a key set to null removes it.
    select coalesce(jsonb_object_agg(f.key,f.value),'{}'::jsonb) into v_fields from jsonb_each(v_fields) f
      where nullif(f.value,'null'::jsonb) is distinct from v_old->'type_fields'->f.key;
    if v_fields='{}'::jsonb and v_new_depends=v_depends then continue; end if;
    v_answer:=whimwren_private.task_board_switch_write_v1(p_owner,t.id,v_fields,
      case when v_new_depends<>v_depends then v_new_depends end);
    if v_answer->>'status' is distinct from 'committed' then
      v_problems:=v_problems||jsonb_build_object('kind','write_refused','text',left(t.id::text,8)||' '
        ||coalesce(v_answer->>'error_code',v_answer->>'status','failed'));
      continue;
    end if;
    v_updated:=v_updated+1;
    v_written:=v_written||jsonb_build_object(t.id::text,jsonb_build_object('type_fields',v_fields)
      ||case when v_new_depends<>v_depends then jsonb_build_object('relations',jsonb_build_object('depends_on',v_new_depends))
        else '{}'::jsonb end);
  end loop;

  insert into whimwren_private.task_board_policy_v1(project_id,user_id,live,updated_at)
    values(p_project,p_owner,true,pg_catalog.clock_timestamp())
    on conflict (project_id) do update set user_id=excluded.user_id,live=true,updated_at=excluded.updated_at;
  v_kinds:=whimwren_private.task_board_switch_states_v1(p_owner,p_project);

  -- Whoever holds a live claim goes on holding the task: one occupancy per task, from the claim that lasts longest.
  for c in select distinct on (w.task_id) w.* from whimwren_private.work_claims_v1 w
      where w.user_id=p_owner and w.status in ('ACTIVE','DRAINING') and w.expires_at>pg_catalog.clock_timestamp()
        and v_tasks ? w.task_id::text and not (v_tasks->w.task_id::text->>'completed')::boolean
      order by w.task_id,(w.holder_binding_id is not null and w.holder_session_ref is not null) desc,w.expires_at desc loop
    if c.holder_binding_id is null or c.holder_session_ref is null then
      v_without:=v_without||jsonb_build_object('task_id',c.task_id,'holder_label',c.holder_label);
      continue;
    end if;
    update whimwren_private.task_occupancies_v1 o set ended_at=pg_catalog.clock_timestamp(),
        end_reason=case when o.confirmed_at is null then 'unconfirmed' else 'expired' end
      where o.user_id=p_owner and o.task_id=c.task_id and o.ended_at is null
        and not exists(select 1 from whimwren_private.task_occupancies_live_v1(p_owner) x where x.id=o.id);
    if exists(select 1 from whimwren_private.task_occupancies_v1 o
      where o.user_id=p_owner and o.task_id=c.task_id and o.ended_at is null) then continue; end if;
    insert into whimwren_private.task_occupancies_v1(user_id,task_id,project_id,binding_id,session_ref,holder_label,
      holder_client,holder_session_title,kind,idempotency_key,request_hash,confirmed_at,expires_at,last_active_at)
    values(p_owner,c.task_id,p_project,c.holder_binding_id,c.holder_session_ref,c.holder_label,c.holder_client,
      c.holder_session_title,v_kinds->c.task_id::text->>'kind','switch:'||pg_catalog.gen_random_uuid(),
      pg_catalog.encode(extensions.digest(pg_catalog.convert_to(c.claim_id::text,'UTF8'),'sha256'),'hex'),
      pg_catalog.clock_timestamp(),
      greatest(c.expires_at,pg_catalog.clock_timestamp()+interval '7200 seconds'),pg_catalog.clock_timestamp());
    v_added:=v_added+1;
  end loop;

  v_answer:=whimwren_private.project_board_write_v1(p_project,p_owner,'owner','set_state',
    jsonb_build_object('state','read_only','expected_version',p_version),'{}'::jsonb);
  if v_answer->>'status' is distinct from 'ok' then
    raise exception 'task_board_switch: board not set read_only (%)',v_answer->>'error_code';
  end if;
  return jsonb_build_object('problems',v_problems,'occupancies_added',v_added,'claims_without_session',v_without,
    'updated',v_updated,'written',v_written);
end $$;

-- Back to the text board: who holds or stops a task is written into its "现在" cell, tasks registered since the switch
-- become rows, and every occupancy ends. Claims and pull request bindings are not touched.
create function whimwren_private.task_board_switch_to_old_v1(p_owner uuid,p_project uuid,p_version integer)
returns jsonb language plpgsql volatile set search_path='' as $$
declare
  v_switched_at timestamptz;
  v_before jsonb;
  v_holder jsonb;
  v_named text[]:='{}';
  v_bodies jsonb:='{}'::jsonb;
  s record; t record; a record;
  v_lines text[]; v_cell text[]; v_ids text[]; v_all text[]; v_mine text[]; v_level text; v_old text; i integer; v_at integer; v_max integer;
  v_task text; v_fields jsonb; v_text text; v_key text; v_row text; v_body text;
  v_appended integer:=0; v_ended integer; v_changed boolean:=false; v_answer jsonb; v_version integer:=p_version;
  v_problems jsonb:='[]'::jsonb;
begin
  select w.updated_at into v_switched_at from whimwren_private.task_board_policy_v1 w where w.project_id=p_project;
  v_before:=whimwren_private.task_board_switch_states_v1(p_owner,p_project);
  select coalesce(jsonb_object_agg(o.task_id::text,
      pg_catalog.replace(coalesce(o.holder_label,o.holder_client,b.agent_name,'agent'),'；',',')),'{}'::jsonb)
    into v_holder
    from whimwren_private.task_occupancies_live_v1(p_owner) o
    left join public.whimwren_agent_bindings b on b.id=o.binding_id and b.user_id=o.user_id
    where o.project_id=p_project;
  update whimwren_private.task_occupancies_v1 o set ended_at=pg_catalog.clock_timestamp(),
      end_reason=case when o.confirmed_at is null then 'unconfirmed' else 'expired' end
    where o.user_id=p_owner and o.project_id=p_project and o.ended_at is null
      and not exists(select 1 from whimwren_private.task_occupancies_live_v1(p_owner) x where x.id=o.id);
  -- Off from here: board_lines_v1 reads the text board only when the switch is off.
  update whimwren_private.task_board_policy_v1 w set live=false,updated_at=pg_catalog.clock_timestamp()
    where w.project_id=p_project;

  -- The text of the "现在" cell of one task.
  for t in select k.key as id,k.value as state,m.type_fields as fields
      from jsonb_each(v_before) k
      join public.whimwren_memories m on m.id=k.key::uuid and m.user_id=p_owner
      where not (k.value->>'completed')::boolean loop
    v_text:=coalesce(t.fields->>'board_progress','');
    v_text:=pg_catalog.regexp_replace(v_text,'^▶️ 占住：[^；]*(；|$)','');
    if v_text like '⏸%' and jsonb_typeof(t.fields->'board_pause') is distinct from 'object' then
      v_text:=pg_catalog.regexp_replace(v_text,'^⏸️?\s*','');
    elsif v_text like '🙋%' and t.fields->'board_waiting'->>'on' is distinct from 'owner' then
      v_text:=pg_catalog.regexp_replace(v_text,'^🙋\s*','');
    elsif v_text like any(array['⛔%','📏%','🔔%']) and t.fields->'board_waiting'->>'on' is distinct from 'external'
        and not (t.state->>'blocked')::boolean then
      v_text:=pg_catalog.regexp_replace(v_text,'^(⛔|📏|🔔)\s*','');
    end if;
    v_old:=pg_catalog.regexp_replace(v_text,'^(⏸️?|🙋|⛔|📏|🔔)\s*','');
    if jsonb_typeof(t.fields->'board_pause')='object' then
      v_text:=btrim(coalesce(t.fields->'board_pause'->>'note',''),E' \t\r\n');
      if v_text not like '⏸%' then v_text:=btrim('⏸️ '||v_text); end if;
    elsif t.fields->'board_waiting'->>'on'='owner' then
      v_text:=btrim(coalesce(t.fields->'board_waiting'->>'note',''),E' \t\r\n');
      if v_text not like '🙋%' then v_text:=btrim('🙋 '||v_text); end if;
    elsif t.fields->'board_waiting'->>'on'='external' then
      v_text:=btrim(coalesce(t.fields->'board_waiting'->>'note',''),E' \t\r\n');
      if not (v_text like any(array['⛔%','📏%','🔔%'])) then v_text:=btrim('⛔ '||v_text); end if;
    elsif v_holder ? t.id then
      v_text:='▶️ 占住：'||(v_holder->>t.id)||case when v_text<>'' then '；'||v_text else '' end;
    end if;
    -- How far the work got stays behind the reason it stopped, once.
    if pg_catalog.strpos(v_text,v_old)=0 then v_text:=v_text||'；'||v_old; end if;
    v_before:=pg_catalog.jsonb_set(v_before,array[t.id],t.state||jsonb_build_object(
      'now',btrim(pg_catalog.regexp_replace(pg_catalog.replace(v_text,'|','／'),E'[\r\n]+',' ','g')),
      'lane',t.fields->>'board_lane','board_level',t.fields->>'board_level',
      'says',jsonb_strip_nulls(coalesce(t.fields,'{}'::jsonb)) ?| array['board_pause','board_waiting','board_progress']
        or v_holder ? t.id,'new',(select m.created_at>v_switched_at from public.whimwren_memories m
        where m.id=t.id::uuid)));
  end loop;

  for s in select x.section_key,x.body from whimwren_private.project_board_sections_v1 x
      where x.project_id=p_project and x.section_key in ('queue','later','tool_backlog')
      order by pg_catalog.array_position(array['queue','later','tool_backlog'],x.section_key) loop
    v_lines:=pg_catalog.string_to_array(s.body,E'\n');
    for i in 1..coalesce(pg_catalog.array_length(v_lines,1),0) loop
      if v_lines[i] !~ '^\| *[0-9]+ *\|' then continue; end if;
      v_cell:=pg_catalog.string_to_array(v_lines[i],'|');
      if cardinality(v_cell)<>8 then continue; end if;
      v_ids:='{}'; v_all:='{}'; v_mine:='{}';
      for v_task in select k.key from pg_catalog.regexp_matches(v_cell[7],
            '(?<![0-9a-f])[0-9a-f]{8}(?![0-9a-f])','g') with ordinality r(m,n)
          join jsonb_each(v_before) k on left(k.key,8)=r.m[1] order by r.n loop
        if v_task=any(v_all) then continue; end if;
        v_all:=v_all||v_task;
        -- The first row that names a task is the one the old board reads: a later one keeps its own words and level.
        if v_task=any(v_named) then continue; end if;
        v_named:=v_named||v_task;
        v_mine:=v_mine||v_task;
        if v_before->v_task->>'lane' is not null or (v_before->v_task->>'says')::boolean then v_ids:=v_ids||v_task; end if;
      end loop;
      -- The level of a row that names one task. Without a lane the task was never read from a row, so only a level
      -- it was given since is written.
      if cardinality(v_all)=1 and cardinality(v_mine)=1 and (v_before->v_all[1]->>'lane' is not null
          or v_before->v_all[1]->>'board_level' is not null) then
        v_level:=coalesce(case v_before->v_all[1]->>'board_level' when 'P0' then '🔴' when 'P1' then '🟠'
          when 'P2' then '🟡' when 'P3' then '🔵' end,'');
        if v_level<>coalesce(pg_catalog.substring(v_cell[3],'🔴|🟠|🟡|🔵'),'') then
          v_cell[3]:=case when v_level='' then ' ' else ' '||v_level||' ' end;
          v_lines[i]:=pg_catalog.array_to_string(v_cell,'|');
        end if;
      end if;
      if cardinality(v_ids)=0 then continue; end if;
      -- A row of several tasks starts with the one that stops it first: paused, then waiting, then held. What the
      -- others say follows, once each.
      select u.id into v_task from pg_catalog.unnest(v_ids) with ordinality u(id,n)
        order by case when v_before->u.id->>'now' like '⏸%' then 0 when v_before->u.id->>'now' like '🙋%' then 1
          when v_before->u.id->>'now' like any(array['⛔%','📏%','🔔%']) then 2
          when v_holder ? u.id then 3 else 4 end,u.n limit 1;
      v_text:=v_before->v_task->>'now';
      for v_old in select pg_catalog.regexp_replace(v_before->u.id->>'now','^▶️ 占住：[^；]*(；|$)','')
          from pg_catalog.unnest(v_ids) with ordinality u(id,n) where u.id<>v_task order by u.n loop
        if pg_catalog.strpos(v_text,v_old)=0 then v_text:=v_text||'；'||v_old; end if;
      end loop;
      -- Without a lane the words of the row were never moved into the task, so they stay behind the new ones.
      if v_before->v_task->>'lane' is null then
        v_old:=pg_catalog.regexp_replace(btrim(v_cell[6]),'^▶️ 占住：[^；]*(；|$)','');
        v_text:=case when pg_catalog.starts_with(v_old,v_text) then v_old when pg_catalog.strpos(v_text,v_old)>0 then v_text
          else v_text||'；'||v_old end;
      end if;
      if v_text<>btrim(v_cell[6]) then
        v_cell[6]:=' '||v_text||' ';
        v_lines[i]:=pg_catalog.array_to_string(v_cell,'|');
      end if;
    end loop;
    v_bodies:=v_bodies||jsonb_build_object(s.section_key,pg_catalog.array_to_string(v_lines,E'\n'));
  end loop;

  for a in select k.key as id,k.value as state from jsonb_each(v_before) k
      join public.whimwren_memories m on m.id=k.key::uuid and m.user_id=p_owner
      where not (k.value->>'completed')::boolean and not k.key=any(v_named)
        and ((k.value->>'new')::boolean or k.value->>'lane' is not null or k.value->>'board_level' is not null
          or (k.value->>'says')::boolean)
      order by m.created_at,k.key loop
    v_key:=case a.state->>'lane' when 'later' then 'later' when 'tool' then 'tool_backlog' else 'queue' end;
    if not v_bodies ? v_key then
      select k.key into v_key from jsonb_object_keys(v_bodies) k(key)
        order by pg_catalog.array_position(array['queue','later','tool_backlog'],k.key) limit 1;
    end if;
    if v_key is null then
      v_problems:=v_problems||jsonb_build_object('kind','no_task_sections');
      exit;
    end if;
    v_body:=v_bodies->>v_key;
    v_lines:=pg_catalog.string_to_array(v_body,E'\n');
    v_at:=0; v_max:=0;
    for i in 1..coalesce(pg_catalog.array_length(v_lines,1),0) loop
      if v_lines[i] like '|%' then v_at:=i; end if;
      if v_lines[i] ~ '^\| *[0-9]+ *\|' then
        v_max:=greatest(v_max,pg_catalog.substring(v_lines[i],'^\| *([0-9]{1,9})')::integer);
      end if;
    end loop;
    v_row:='| '||(v_max+1)||' | '||coalesce(case a.state->>'level' when 'P0' then '🔴' when 'P1' then '🟠'
        when 'P2' then '🟡' when 'P3' then '🔵' end,'')||' | '
      ||btrim(pg_catalog.regexp_replace(pg_catalog.replace(a.state->>'title','|','／'),E'[\r\n]+',' ','g'))
      ||' |  | '||(a.state->>'now')||' | '||left(a.id,8)||' |';
    if v_at=0 then
      v_body:=v_body||E'| 序 | 级 | 事项 | 谁做 | 现在 | 任务号 |\n|---|---|---|---|---|---|\n'||v_row||E'\n';
    else
      v_body:=pg_catalog.array_to_string(v_lines[1:v_at]||v_row||v_lines[v_at+1:],E'\n');
      if right(v_body,1)<>E'\n' then v_body:=v_body||E'\n'; end if;
    end if;
    v_bodies:=v_bodies||jsonb_build_object(v_key,v_body);
    v_appended:=v_appended+1;
  end loop;

  for s in select x.section_key,x.body,x.locked from whimwren_private.project_board_sections_v1 x
      where x.project_id=p_project and v_bodies ? x.section_key order by x.position loop
    if v_bodies->>s.section_key<>s.body then
      perform whimwren_private.project_board_edit_v1(p_project,s.section_key,v_bodies->>s.section_key,s.locked,'owner',
        'task board switched back');
      v_changed:=true;
    end if;
  end loop;
  if v_changed then
    v_version:=v_version+1;
    update whimwren_private.project_boards_v1 x set content_version=v_version,updated_at=pg_catalog.clock_timestamp()
      where x.project_id=p_project;
  end if;
  if exists(select 1 from whimwren_private.project_boards_v1 x where x.project_id=p_project and x.view_kind='sections') then
    v_answer:=whimwren_private.project_board_write_v1(p_project,p_owner,'owner','set_state',
      jsonb_build_object('state','open','expected_version',v_version),'{}'::jsonb);
    if v_answer->>'status' is distinct from 'ok' then
      raise exception 'task_board_switch: board not set open (%)',v_answer->>'error_code';
    end if;
  end if;

  update whimwren_private.task_occupancies_v1 o set ended_at=pg_catalog.clock_timestamp(),end_reason='switched_off'
    where o.user_id=p_owner and o.project_id=p_project and o.ended_at is null;
  get diagnostics v_ended=row_count;
  return jsonb_build_object('problems',v_problems,'occupancies_ended',v_ended,'rows_appended',v_appended);
end $$;

-- Both directions. A run that is dry or met a problem is rolled back as a whole; what it found is still answered.
create function whimwren_private.task_board_switch_v1(p_owner uuid,p_project uuid,p_direction text,p_dry boolean,p_key text)
returns jsonb language plpgsql volatile set search_path='' as $$
declare
  b whimwren_private.project_boards_v1;
  v_request constant jsonb:=jsonb_build_object('project_id',p_project,'direction',p_direction);
  v_receipt jsonb; v_before jsonb; v_after jsonb; v_run jsonb; v_items jsonb; v_result jsonb; v_live boolean;
begin
  select x.* into b from whimwren_private.project_boards_v1 x where x.project_id=p_project for update;
  perform whimwren_private.work_claim_lock(p_owner);
  if not p_dry then
    select r.metadata into v_receipt from public.whimwren_audit_receipts r
      where r.user_id=p_owner and r.operation='task_board_switch' and r.context_key='project:'||p_project
        and r.metadata->>'idempotency_key'=p_key limit 1;
    if v_receipt is not null then
      if v_receipt->'request'<>v_request then
        return jsonb_build_object('status','rejected','error_code','idempotency_conflict');
      end if;
      return (v_receipt->'result')||jsonb_build_object('replayed',true);
    end if;
  end if;
  if b.project_id is null or b.view_kind<>'sections'
      or not exists(select 1 from whimwren_private.project_board_sections_v1 s where s.project_id=p_project) then
    return whimwren_private.project_board_refused_v1(whimwren_private.project_board_reason_v1('board_not_sections'));
  end if;
  v_live:=whimwren_private.board_live_v1(p_owner,p_project);
  if p_direction='to_new' and v_live then
    return whimwren_private.project_board_refused_v1(whimwren_private.project_board_reason_v1('board_already_switched'));
  elsif p_direction='to_old' and not v_live then
    return whimwren_private.project_board_refused_v1(whimwren_private.project_board_reason_v1('board_not_switched'));
  end if;

  begin
    v_before:=whimwren_private.task_board_switch_states_v1(p_owner,p_project);
    if p_direction='to_new' then
      v_run:=whimwren_private.task_board_switch_to_new_v1(p_owner,p_project,b.content_version);
    else
      v_run:=whimwren_private.task_board_switch_to_old_v1(p_owner,p_project,b.content_version);
    end if;
    v_after:=whimwren_private.task_board_switch_states_v1(p_owner,p_project);
    select coalesce(jsonb_agg(jsonb_build_object('task_id',k.key,'title',k.value->>'title',
        'before',(v_before->k.key)-array['title','completed','blocked','kind'],
        'after',k.value-array['title','completed','blocked','kind'],
        'state_changed',v_before->k.key->>'state' is distinct from k.value->>'state',
        'level_changed',v_before->k.key->>'level' is distinct from k.value->>'level')
        ||case when v_run->'written' ? k.key then jsonb_build_object('written',v_run->'written'->k.key)
          else '{}'::jsonb end order by k.key),'[]'::jsonb)
      into v_items from jsonb_each(v_after) k where not (k.value->>'completed')::boolean;
    v_result:=jsonb_build_object('status','ok','project_id',p_project,'direction',p_direction,'dry_run',p_dry,
      'switched',p_direction='to_new','problems',v_run->'problems','items',v_items,
      'counts',(v_run-array['problems','written','claims_without_session'])
        ||jsonb_build_object('tasks',jsonb_array_length(v_items)))
      ||case when v_run ? 'claims_without_session'
        then jsonb_build_object('claims_without_session',v_run->'claims_without_session') else '{}'::jsonb end;
    if p_dry or v_run->'problems'<>'[]'::jsonb then
      raise exception using errcode='RB002',message='task_board_switch_rollback';
    end if;
    insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,metadata)
      values(p_owner,null,'project:'||p_project,'task_board_switch','project',p_project::text,
        jsonb_build_object('idempotency_key',p_key,'request',v_request,'result',v_result));
  exception when sqlstate 'RB002' then
    -- Nothing was written, so the switch is as it was.
    v_result:=v_result||jsonb_build_object('switched',v_live);
    if not p_dry then
      return v_result||jsonb_build_object('status','rejected','error_code','switch_rows_unread');
    end if;
  end;
  return v_result;
end $$;

create function public.whimwren_task_board_switch_v1(p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_owner uuid; v_refused jsonb;
begin
  -- A signed-in human only: no agent connection (client_id) and no anonymous caller.
  v_owner:=whimwren_private.authorization_owner_v12();
  if jsonb_typeof(p_input) is distinct from 'object'
      or p_input-array['project_id','direction','dry_run','idempotency_key']<>'{}'::jsonb
      or coalesce(p_input->>'project_id','') !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      or coalesce(p_input->>'direction','') not in ('to_new','to_old')
      or jsonb_typeof(p_input->'dry_run') is distinct from 'boolean'
      or jsonb_typeof(p_input->'idempotency_key') is distinct from 'string'
      or char_length(p_input->>'idempotency_key') not between 8 and 160 then
    raise exception 'invalid_input' using errcode='22023';
  end if;
  v_refused:=whimwren_private.project_board_owned_v1(v_owner,p_input->>'project_id');
  if v_refused is not null then return v_refused; end if;
  return whimwren_private.task_board_switch_v1(v_owner,(p_input->>'project_id')::uuid,p_input->>'direction',
    (p_input->>'dry_run')::boolean,p_input->>'idempotency_key');
end $$;

-- While the project is switched over, the text board stays closed.
do $patch$
declare
  v_def text; v_count integer;
  v_anchor constant text:=$a$  if (p_input->>'expected_version')::integer<>v_version then$a$;
begin
  v_def:=replace(pg_catalog.pg_get_functiondef(
    'whimwren_private.project_board_write_v1(uuid,uuid,text,text,jsonb,jsonb)'::regprocedure),E'\r\n',E'\n');
  v_count:=(length(v_def)-length(replace(v_def,v_anchor,'')))/length(v_anchor);
  if v_count<>1 then raise exception 'task_board_switch: board write anchor (%)',v_count; end if;
  execute replace(v_def,v_anchor,$r$  if p_op='set_state' and p_input->>'state'='open' and whimwren_private.board_live_v1(p_user,p_project) then
    v_reasons:=v_reasons||whimwren_private.project_board_reason_v1('board_switched');
  end if;
$r$||v_anchor);
end $patch$;

revoke all on function whimwren_private.task_board_switch_states_v1(uuid,uuid),
  whimwren_private.task_board_switch_write_v1(uuid,uuid,jsonb,jsonb),
  whimwren_private.task_board_switch_to_new_v1(uuid,uuid,integer),
  whimwren_private.task_board_switch_to_old_v1(uuid,uuid,integer),
  whimwren_private.task_board_switch_v1(uuid,uuid,text,boolean,text)
  from public,anon,authenticated,service_role;
revoke all on function public.whimwren_task_board_switch_v1(jsonb) from public,anon,authenticated,service_role;
do $gateway_acl$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='clued_worker_gateway') then
    revoke all on function public.whimwren_task_board_switch_v1(jsonb) from clued_worker_gateway;
  end if;
end $gateway_acl$;
grant execute on function public.whimwren_task_board_switch_v1(jsonb) to authenticated;
