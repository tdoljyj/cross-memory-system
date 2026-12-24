-- Renaming a Project keeps its old name as an alias; names and aliases are unique across one account's
-- recognized, unmerged Projects; both Project lists also match aliases (Task c713fafc).
set local lock_timeout='5s';

-- The comparison key of a name is its normalized form, or the trimmed lower-case text when that is empty.
-- Only newly added keys are checked, so an existing collision never blocks an unrelated write.
create function whimwren_private.project_name_guard_v1() returns trigger
language plpgsql security definer set search_path='' as $$
declare v_old_keys text[]:='{}'; v_added text[]; v_conflict uuid;
begin
  if new.merged_into_project_id is not null or not (new.project_recognized_v2
      -- A confirmed v1 insert is marked recognized only after this trigger has run.
      or (tg_op='INSERT' and new.project_schema_version<>2
        and (new.certainty_status='confirmed' or new.confirmed_at is not null))) then
    return new;
  end if;
  if tg_op='UPDATE' then
    select coalesce(array_agg(coalesce(nullif(whimwren_private.normalize_project_name(x),''),lower(btrim(x)))),'{}')
      into v_old_keys from unnest(array[old.name]||old.aliases) x;
  end if;
  if tg_op='INSERT' or new.name is distinct from old.name then
    if whimwren_private.normalize_project_name(new.name)='' then
      raise exception 'invalid_project_name' using errcode='22023';
    end if;
  end if;
  if tg_op='UPDATE' and new.name is distinct from old.name then
    select coalesce(array_agg(a order by ord),'{}') into new.aliases
      from unnest(new.aliases) with ordinality t(a,ord)
      where lower(btrim(a))<>lower(btrim(new.name));
    -- Text lookups ignore case only, so every other spelling of the old name stays findable.
    if lower(btrim(old.name))<>lower(btrim(new.name)) then
      if not exists(select 1 from unnest(new.aliases) a where lower(a)=lower(old.name)) then
        new.aliases:=new.aliases||old.name;
      end if;
      -- Text such as project:<name> may carry the old name without its spaces or punctuation.
      if old.normalized_name<>lower(old.name) and old.normalized_name<>lower(btrim(new.name))
          and not exists(select 1 from unnest(new.aliases) a where lower(a)=old.normalized_name) then
        new.aliases:=new.aliases||old.normalized_name;
      end if;
    end if;
    if cardinality(new.aliases)>20 then
      raise exception 'rename_alias_limit_exceeded' using errcode='22023';
    end if;
  end if;
  -- A merge only moves names that already exist: the sources merged into this Project under this very
  -- receipt (the merge writes the source first, then the target) do not count as a new collision.
  if tg_op='UPDATE' and new.receipt_id is distinct from old.receipt_id then
    select v_old_keys||coalesce(array_agg(coalesce(nullif(whimwren_private.normalize_project_name(x),''),lower(btrim(x)))),'{}')
      into v_old_keys from public.whimwren_projects s, unnest(array[s.name]||s.aliases) x
      where s.user_id=new.user_id and s.merged_into_project_id=new.id and s.receipt_id=new.receipt_id;
  end if;
  select coalesce(array_agg(k),'{}') into v_added from (
    select coalesce(nullif(whimwren_private.normalize_project_name(x),''),lower(btrim(x))) k
    from unnest(array[new.name]||new.aliases) x) keys
  where k<>all(v_old_keys);
  select p.id into v_conflict from public.whimwren_projects p
    where p.user_id=new.user_id and p.id<>new.id and p.project_recognized_v2 and p.merged_into_project_id is null
      and exists(select 1 from unnest(array[p.name]||p.aliases) x
        where coalesce(nullif(whimwren_private.normalize_project_name(x),''),lower(btrim(x)))=any(v_added))
    order by p.id limit 1;
  if v_conflict is not null then
    raise exception '%','project_name_taken:'||v_conflict using errcode='23505';
  end if;
  return new;
end $$;

revoke all on function whimwren_private.project_name_guard_v1() from public,anon,authenticated,service_role;

create trigger whimwren_projects_name_guard_v1 before insert or update of name,aliases on public.whimwren_projects
  for each row execute function whimwren_private.project_name_guard_v1();

create function pg_temp.project_rename_patch(sig text,anchor text,replacement text) returns void
language plpgsql as $$
-- Some production bodies carry CRLF line breaks; the anchors are LF.
declare body text:=replace(pg_get_functiondef(sig::regprocedure),E'\r\n',E'\n');
begin
  if length(body)-length(replace(body,anchor,''))<>length(anchor) then
    raise exception 'project_rename_anchor_mismatch: % / %',sig,left(anchor,80); end if;
  execute replace(body,anchor,replacement);
end $$;

select pg_temp.project_rename_patch(sig,
  $a$and (not (p_input ? 'query') or p.name ilike '%'||replace(p_input->>'query','%','\%')||'%' escape '\')$a$,
  $r$and (not (p_input ? 'query') or p.name ilike '%'||replace(p_input->>'query','%','\%')||'%' escape '\'
        or exists(select 1 from unnest(p.aliases) alias_name
          where alias_name ilike '%'||replace(p_input->>'query','%','\%')||'%' escape '\'))$r$)
from unnest(array['whimwren_private.project_list_v2_for_owner(uuid,jsonb)',
  'public.whimwren_project_list_v2(text,jsonb)']) sig;

-- A merge must not collapse the spellings a rename keeps: it drops only names equal when case is ignored.
select pg_temp.project_rename_patch('whimwren_private.project_merge_apply_v1(uuid,uuid,jsonb,public.whimwren_audit_receipts,public.whimwren_projects)',
  $a$v_key:=coalesce(nullif(whimwren_private.normalize_project_name(v_target.name),''),lower(btrim(v_target.name)));$a$,
  $r$v_key:=lower(btrim(v_target.name));$r$);
select pg_temp.project_rename_patch('whimwren_private.project_merge_apply_v1(uuid,uuid,jsonb,public.whimwren_audit_receipts,public.whimwren_projects)',
  $a$coalesce(nullif(whimwren_private.normalize_project_name(alias),''),lower(alias)) k$a$,
  $r$lower(alias) k$r$);

notify pgrst,'reload schema';
