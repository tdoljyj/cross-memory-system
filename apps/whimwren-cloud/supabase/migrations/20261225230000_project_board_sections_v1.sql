-- Project board, online sections (Task 8e58eb40; plan PLAN-5f713213-board-single-online-r5-20261225 §1, §3, batch 1).
-- A project's board is stored section by section in the database, the only copy. The signed-in Owner reads and edits
-- it on the web; a local script reads and writes it with a P-256 key the Owner allowed for that one project, through
-- the Worker's POST /project-board/v1 (the Worker verifies the signature; the two key functions are gateway only).
-- No MCP tool and no Whimwren connection can write a board.
--
-- Every function takes one jsonb. A malformed input raises invalid_input (22023); a business refusal is answered as
-- {status:'rejected',error_code,reasons:[{code,section_key?}],content_version?,board_state?} with every reason at once.
-- Text is stored with LF only.

set local lock_timeout = '5s';

-- 1. Tables -------------------------------------------------------------------------

alter table whimwren_private.project_boards_v1
  drop constraint project_boards_v1_view_kind_check,
  add constraint project_boards_v1_view_kind_check check (view_kind in ('generic','sections')),
  -- Not the version column: the listing setting raises that one, and it says nothing about the content.
  add column content_version integer not null default 0 check (content_version>=0),
  add column board_state text not null default 'read_only' check (board_state in ('open','read_only'));

create table whimwren_private.project_board_sections_v1 (
  project_id uuid not null references public.whimwren_projects(id) on delete cascade,
  section_key text not null check (section_key ~ '^[a-z][a-z0-9_]*$'),
  position integer not null check (position>=0),
  emoji text not null,
  title text not null,
  body text not null,
  locked boolean not null,
  whole_file boolean not null,
  version integer not null check (version>0),
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  updated_by text not null,
  primary key (project_id,section_key),
  unique (project_id,position)
);

-- Every version of a section: the newest 50 edits of each, and every imported one.
create table whimwren_private.project_board_versions_v1 (
  project_id uuid not null references public.whimwren_projects(id) on delete cascade,
  section_key text not null,
  version integer not null check (version>0),
  body text not null,
  position integer not null,
  emoji text not null,
  title text not null,
  locked boolean not null,
  whole_file boolean not null,
  kind text not null check (kind in ('import','edit')),
  actor text not null,
  note text not null,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  primary key (project_id,section_key,version)
);

create table whimwren_private.project_board_keys_v1 (
  project_id uuid not null references public.whimwren_projects(id) on delete cascade,
  thumbprint text not null check (thumbprint ~ '^[0-9a-f]{64}$'),
  public_jwk jsonb not null,
  label text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  added_at timestamptz not null default pg_catalog.clock_timestamp(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  primary key (project_id,thumbprint),
  check (thumbprint=whimwren_private.script_identity_thumbprint_v1(public_jwk))
);

alter table whimwren_private.project_board_sections_v1 enable row level security;
alter table whimwren_private.project_board_versions_v1 enable row level security;
alter table whimwren_private.project_board_keys_v1 enable row level security;
revoke all on table whimwren_private.project_board_sections_v1,whimwren_private.project_board_versions_v1,
  whimwren_private.project_board_keys_v1 from public,anon,authenticated,service_role;

-- 2. Private helpers ----------------------------------------------------------------

create function whimwren_private.project_board_refused_v1(p_reasons jsonb,p_version integer default null,p_state text default null)
returns jsonb language sql immutable set search_path='' as $$
  select jsonb_build_object('status','rejected','error_code',p_reasons->0->>'code','reasons',p_reasons)
    || jsonb_strip_nulls(jsonb_build_object('content_version',p_version,'board_state',p_state))
$$;

create function whimwren_private.project_board_reason_v1(p_code text,p_section text default null)
returns jsonb language sql immutable set search_path='' as $$
  select jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('code',p_code,'section_key',p_section)))
$$;

-- A non-negative integer of at most nine digits, written as a JSON number.
create function whimwren_private.project_board_int_v1(p_value jsonb)
returns boolean language sql immutable set search_path='' as $$
  select coalesce(jsonb_typeof(p_value)='number' and p_value#>>'{}' ~ '^[0-9]{1,9}$',false)
$$;

-- LF text without a byte order mark that ends a line; only a whole-file section may hold '## ' headings.
create function whimwren_private.project_board_body_ok_v1(p_body text,p_whole_file boolean)
returns boolean language sql immutable set search_path='' as $$
  select position(chr(13) in p_body)=0 and left(p_body,1)<>chr(65279)
    and (p_body='' or right(p_body,1)=chr(10))
    and (p_whole_file or p_body !~ '(^|\n)## ')
$$;

-- The board and its sections in one statement, so one snapshot. p_only keeps the named sections (null: all);
-- p_bodies names the sections that carry their text (null: all). section_keys always lists every section.
create function whimwren_private.project_board_content_v1(p_project uuid,p_only text[],p_bodies text[])
returns jsonb language sql volatile set search_path='' as $$
  select jsonb_build_object(
    'content_version',coalesce(b.content_version,0),
    'view_kind',coalesce(b.view_kind,'generic'),
    'board_state',coalesce(b.board_state,'read_only'),
    'section_keys',coalesce((select jsonb_agg(s.section_key order by s.position)
      from whimwren_private.project_board_sections_v1 s where s.project_id=p_project),'[]'::jsonb),
    'sections',coalesce((select jsonb_agg(jsonb_build_object('section_key',s.section_key,'position',s.position,
        'emoji',s.emoji,'title',s.title,'locked',s.locked,'whole_file',s.whole_file,'version',s.version,
        'body_sha256',encode(extensions.digest(convert_to(s.body,'UTF8'),'sha256'),'hex'),
        'updated_at',s.updated_at,'updated_by',s.updated_by)
        || case when p_bodies is null or s.section_key=any(p_bodies) then jsonb_build_object('body',s.body)
          else '{}'::jsonb end order by s.position)
      from whimwren_private.project_board_sections_v1 s
      where s.project_id=p_project and (p_only is null or s.section_key=any(p_only))),'[]'::jsonb))
  from (select 1) one
  left join whimwren_private.project_boards_v1 b on b.project_id=p_project
$$;

-- One new version of a section that stays in place: the current row, its history, and at most 50 edits kept.
create function whimwren_private.project_board_edit_v1(p_project uuid,p_section text,p_body text,p_locked boolean,
  p_actor text,p_note text)
returns integer language plpgsql volatile set search_path='' as $$
declare v_version integer; s whimwren_private.project_board_sections_v1;
begin
  select coalesce(max(v.version),0)+1 into v_version from whimwren_private.project_board_versions_v1 v
    where v.project_id=p_project and v.section_key=p_section;
  update whimwren_private.project_board_sections_v1 x set body=p_body,locked=p_locked,version=v_version,
    updated_at=pg_catalog.clock_timestamp(),updated_by=p_actor
    where x.project_id=p_project and x.section_key=p_section returning x.* into s;
  insert into whimwren_private.project_board_versions_v1(project_id,section_key,version,body,position,emoji,title,
    locked,whole_file,kind,actor,note)
  values(p_project,p_section,v_version,s.body,s.position,s.emoji,s.title,s.locked,s.whole_file,'edit',p_actor,p_note);
  delete from whimwren_private.project_board_versions_v1 v
    where v.project_id=p_project and v.section_key=p_section and v.kind='edit'
      and v.version not in (select k.version from whimwren_private.project_board_versions_v1 k
        where k.project_id=p_project and k.section_key=p_section and k.kind='edit' order by k.version desc limit 50);
  return v_version;
end $$;

-- The only writer. p_op: write, import, set_state (a key; p_input is the op's input) or section (the Owner's web edit;
-- p_input is the web function's input). It locks the board row, so writers of one board run one after another.
create function whimwren_private.project_board_write_v1(p_project uuid,p_user uuid,p_actor text,p_op text,
  p_input jsonb,p_bodies jsonb)
returns jsonb language plpgsql volatile set search_path='' as $$
declare
  b whimwren_private.project_boards_v1;
  s whimwren_private.project_board_sections_v1;
  e jsonb;
  v_reasons jsonb:='[]'::jsonb;
  v_changed jsonb:='[]'::jsonb;
  v_version integer:=0;
  v_view text:='generic';
  v_state text:='read_only';
  v_new_view text;
  v_new_state text;
  v_note text:=coalesce(p_input->>'note','');
  v_blank boolean:=btrim(coalesce(p_input->>'note',''),E' \t\r\n')='';
  v_key text;
  v_body text;
  v_locked boolean;
  v_next integer;
  v_has_sections boolean;
  v_same boolean;
  v_ok jsonb;
  v_created boolean:=false;
begin
  select x.* into b from whimwren_private.project_boards_v1 x where x.project_id=p_project for update;
  if not found and p_op='import' then
    insert into whimwren_private.project_boards_v1(project_id,user_id) values(p_project,p_user)
      on conflict (project_id) do nothing;
    v_created:=found;
    select x.* into b from whimwren_private.project_boards_v1 x where x.project_id=p_project for update;
  end if;
  if b.project_id is not null then
    v_version:=b.content_version; v_view:=b.view_kind; v_state:=b.board_state;
  end if;
  v_has_sections:=exists(select 1 from whimwren_private.project_board_sections_v1 x where x.project_id=p_project);
  v_new_view:=v_view; v_new_state:=v_state;

  if p_op='section' then
    v_key:=p_input->>'section_key';
    select x.* into s from whimwren_private.project_board_sections_v1 x
      where x.project_id=p_project and x.section_key=v_key;
    if v_view<>'sections' or not v_has_sections then
      v_reasons:=v_reasons||whimwren_private.project_board_reason_v1('board_not_sections');
    end if;
    if v_state<>'open' then v_reasons:=v_reasons||whimwren_private.project_board_reason_v1('board_read_only'); end if;
    if s.project_id is null then
      v_reasons:=v_reasons||whimwren_private.project_board_reason_v1('section_not_found',v_key);
    else
      if (p_input->>'expected_version')::integer<>s.version then
        v_reasons:=whimwren_private.project_board_reason_v1('version_conflict',v_key)||v_reasons;
      end if;
      v_body:=s.body; v_locked:=s.locked;
      if p_input ? 'body' then
        v_body:=replace(p_input->>'body',chr(13)||chr(10),chr(10));
        if v_body<>'' and right(v_body,1)<>chr(10) then v_body:=v_body||chr(10); end if;
      elsif p_input ? 'locked' then
        v_locked:=(p_input->>'locked')::boolean;
      else
        select v.body into v_body from whimwren_private.project_board_versions_v1 v
          where v.project_id=p_project and v.section_key=v_key and v.version=(p_input->>'restore_version')::integer;
        if v_body is null then
          v_reasons:=v_reasons||whimwren_private.project_board_reason_v1('section_not_found',v_key);
        end if;
      end if;
      if v_body is not null and not whimwren_private.project_board_body_ok_v1(v_body,s.whole_file) then
        v_reasons:=v_reasons||whimwren_private.project_board_reason_v1('section_body_invalid',v_key);
      end if;
    end if;
    if jsonb_array_length(v_reasons)>0 then
      v_ok:=whimwren_private.project_board_refused_v1(v_reasons,v_version,v_state);
      -- A conflict carries the section as it now is, for the page to show both side by side.
      if v_ok->>'error_code'='version_conflict' then
        v_ok:=v_ok||jsonb_build_object('section',
          whimwren_private.project_board_content_v1(p_project,array[v_key],null)->'sections'->0);
      end if;
      return v_ok;
    end if;
    if v_body<>s.body or v_locked<>s.locked then
      perform whimwren_private.project_board_edit_v1(p_project,v_key,v_body,v_locked,p_actor,v_note);
      v_version:=v_version+1;
      update whimwren_private.project_boards_v1 x set content_version=v_version,updated_at=pg_catalog.clock_timestamp()
        where x.project_id=p_project;
    end if;
    return jsonb_build_object('status','ok','content_version',v_version,
      'section',whimwren_private.project_board_content_v1(p_project,array[v_key],null)->'sections'->0);
  end if;

  if p_op='write' then
    if v_view<>'sections' or not v_has_sections then
      v_reasons:=v_reasons||whimwren_private.project_board_reason_v1('board_not_sections');
    end if;
    if v_state<>'open' then v_reasons:=v_reasons||whimwren_private.project_board_reason_v1('board_read_only'); end if;
  elsif p_op='import' then
    if v_state='open' then v_reasons:=v_reasons||whimwren_private.project_board_reason_v1('board_open'); end if;
  elsif p_input->>'state'='open' and (v_view<>'sections' or not v_has_sections) then
    v_reasons:=v_reasons||whimwren_private.project_board_reason_v1('board_not_sections');
  end if;
  if (p_input->>'expected_version')::integer<>v_version then
    v_reasons:=v_reasons||whimwren_private.project_board_reason_v1('version_conflict');
  end if;

  if p_op='write' and v_has_sections then
    for e in select x.value from jsonb_array_elements(p_input->'sections') with ordinality x order by x.ordinality loop
      v_key:=e->>'section_key'; v_body:=p_bodies->>v_key;
      select x.* into s from whimwren_private.project_board_sections_v1 x
        where x.project_id=p_project and x.section_key=v_key;
      if not found then
        v_reasons:=v_reasons||whimwren_private.project_board_reason_v1('section_not_found',v_key);
      elsif not whimwren_private.project_board_body_ok_v1(v_body,s.whole_file) then
        v_reasons:=v_reasons||whimwren_private.project_board_reason_v1('section_body_invalid',v_key);
      elsif s.locked and s.body<>v_body and v_blank then
        v_reasons:=v_reasons||whimwren_private.project_board_reason_v1('locked_note_required',v_key);
      end if;
    end loop;
  elsif p_op='import' then
    for e in select x.value from jsonb_array_elements(p_input->'sections') with ordinality x order by x.ordinality loop
      v_key:=e->>'section_key'; v_body:=p_bodies->>v_key; v_locked:=(e->>'locked')::boolean;
      select x.* into s from whimwren_private.project_board_sections_v1 x
        where x.project_id=p_project and x.section_key=v_key;
      if not whimwren_private.project_board_body_ok_v1(v_body,(e->>'whole_file')::boolean) then
        v_reasons:=v_reasons||whimwren_private.project_board_reason_v1('section_body_invalid',v_key);
      end if;
      if v_blank and (v_locked or coalesce(s.locked,false))
          and (s.project_id is null or s.body<>v_body or s.locked<>v_locked) then
        v_reasons:=v_reasons||whimwren_private.project_board_reason_v1('locked_note_required',v_key);
      end if;
    end loop;
    -- A locked section the import leaves out is a change to it as well.
    if v_blank then
      for v_key in select x.section_key from whimwren_private.project_board_sections_v1 x
          where x.project_id=p_project and x.locked and not (p_bodies ? x.section_key) order by x.position loop
        v_reasons:=v_reasons||whimwren_private.project_board_reason_v1('locked_note_required',v_key);
      end loop;
    end if;
  end if;
  if jsonb_array_length(v_reasons)>0 then
    -- A refused first import leaves no board row behind.
    if v_created then delete from whimwren_private.project_boards_v1 x where x.project_id=p_project; end if;
    return whimwren_private.project_board_refused_v1(v_reasons,v_version,v_state);
  end if;

  if p_op='write' then
    for e in select x.value from jsonb_array_elements(p_input->'sections') with ordinality x order by x.ordinality loop
      v_key:=e->>'section_key'; v_body:=p_bodies->>v_key;
      select x.* into s from whimwren_private.project_board_sections_v1 x
        where x.project_id=p_project and x.section_key=v_key;
      if s.body<>v_body then
        v_next:=whimwren_private.project_board_edit_v1(p_project,v_key,v_body,s.locked,p_actor,v_note);
        v_changed:=v_changed||jsonb_build_object('section_key',v_key,'version',v_next);
      end if;
    end loop;
    if jsonb_array_length(v_changed)>0 then
      v_version:=v_version+1;
      update whimwren_private.project_boards_v1 x set content_version=v_version,updated_at=pg_catalog.clock_timestamp()
        where x.project_id=p_project;
    end if;
  elsif p_op='import' then
    -- The same sections already on a sections view change nothing.
    select v_view='sections'
        and (select count(*) from whimwren_private.project_board_sections_v1 x where x.project_id=p_project)
          =jsonb_array_length(p_input->'sections')
        and not exists(select 1 from jsonb_array_elements(p_input->'sections') i
          where not exists(select 1 from whimwren_private.project_board_sections_v1 x where x.project_id=p_project
            and x.section_key=i->>'section_key' and x.position=(i->>'position')::integer and x.emoji=i->>'emoji'
            and x.title=i->>'title' and x.locked=(i->>'locked')::boolean and x.whole_file=(i->>'whole_file')::boolean
            and x.body=p_bodies->>(i->>'section_key')))
      into v_same;
    if not v_same then
      delete from whimwren_private.project_board_sections_v1 x where x.project_id=p_project;
      for e in select x.value from jsonb_array_elements(p_input->'sections') x
          order by (x.value->>'position')::integer loop
        v_key:=e->>'section_key';
        select coalesce(max(v.version),0)+1 into v_next from whimwren_private.project_board_versions_v1 v
          where v.project_id=p_project and v.section_key=v_key;
        insert into whimwren_private.project_board_sections_v1(project_id,section_key,position,emoji,title,body,locked,
          whole_file,version,updated_by)
        values(p_project,v_key,(e->>'position')::integer,e->>'emoji',e->>'title',p_bodies->>v_key,
          (e->>'locked')::boolean,(e->>'whole_file')::boolean,v_next,p_actor);
        insert into whimwren_private.project_board_versions_v1(project_id,section_key,version,body,position,emoji,title,
          locked,whole_file,kind,actor,note)
        values(p_project,v_key,v_next,p_bodies->>v_key,(e->>'position')::integer,e->>'emoji',e->>'title',
          (e->>'locked')::boolean,(e->>'whole_file')::boolean,'import',p_actor,v_note);
        v_changed:=v_changed||jsonb_build_object('section_key',v_key,'version',v_next);
      end loop;
      v_version:=v_version+1; v_new_view:='sections'; v_new_state:='read_only';
      update whimwren_private.project_boards_v1 x set content_version=v_version,view_kind=v_new_view,
        board_state=v_new_state,updated_at=pg_catalog.clock_timestamp() where x.project_id=p_project;
    end if;
  else
    if p_input->>'state'='open' then v_new_state:='open';
    elsif p_input->>'state'='read_only' then v_new_state:='read_only';
    else v_new_view:='generic'; v_new_state:='read_only';
    end if;
    -- Without a board row the only reachable states are the ones it already has.
    if b.project_id is not null and (v_new_view<>v_view or v_new_state<>v_state) then
      v_version:=v_version+1;
      update whimwren_private.project_boards_v1 x set content_version=v_version,view_kind=v_new_view,
        board_state=v_new_state,updated_at=pg_catalog.clock_timestamp() where x.project_id=p_project;
    end if;
  end if;

  v_ok:=jsonb_build_object('status','ok','project_id',p_project,'content_version',v_version,
    'view_kind',v_new_view,'board_state',v_new_state);
  if p_op<>'set_state' then v_ok:=v_ok||jsonb_build_object('changed',v_changed); end if;
  return v_ok;
end $$;

-- The signed-in Owner's project: null when it may be used, otherwise the answer to give.
create function whimwren_private.project_board_owned_v1(p_owner uuid,p_requested text)
returns jsonb language plpgsql volatile set search_path='' as $$
declare v_target uuid; v_project uuid;
begin
  select v.effective_project_id into v_target from public.whimwren_project_resolution_v2 v
    where v.user_id=p_owner and v.source_project_id::text=p_requested;
  select p.id into v_project from public.whimwren_projects p
    where p.user_id=p_owner and p.id=v_target and p.merged_into_project_id is null and p.dismissed_at is null
      and whimwren_private.project_is_recognized_v2(p_owner,p.id);
  if v_project is null then
    return whimwren_private.project_board_refused_v1(whimwren_private.project_board_reason_v1('project_not_found'));
  end if;
  if v_project::text<>p_requested then return jsonb_build_object('status','moved','project_id',v_project); end if;
  return null;
end $$;

-- 3. The signed-in Owner (web) --------------------------------------------------------

create function public.whimwren_project_board_sections_v1(p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_owner uuid:=whimwren_private.authorization_owner_v12();
  v_requested text;
  v_project uuid;
  v_answer jsonb;
  v_bodies text[];
  v_history text;
begin
  if jsonb_typeof(p_input) is distinct from 'object'
    or exists(select 1 from jsonb_object_keys(p_input) k where k not in ('project_id','bodies','history','history_version'))
    or jsonb_typeof(p_input->'project_id') is distinct from 'string'
  then raise exception 'invalid_input' using errcode='22023'; end if;
  if p_input ? 'bodies' then
    if jsonb_typeof(p_input->'bodies') is distinct from 'array' then
      raise exception 'invalid_input' using errcode='22023'; end if;
    if exists(select 1 from jsonb_array_elements(p_input->'bodies') x where jsonb_typeof(x)<>'string') then
      raise exception 'invalid_input' using errcode='22023'; end if;
    select coalesce(array_agg(x),'{}') into v_bodies from jsonb_array_elements_text(p_input->'bodies') x;
  end if;
  if (p_input ? 'history' and jsonb_typeof(p_input->'history') is distinct from 'string')
    or (p_input ? 'history_version' and (not (p_input ? 'history')
      or not whimwren_private.project_board_int_v1(p_input->'history_version')))
  then raise exception 'invalid_input' using errcode='22023'; end if;
  v_requested:=lower(p_input->>'project_id');
  v_answer:=whimwren_private.project_board_owned_v1(v_owner,v_requested);
  if v_answer is not null then return v_answer; end if;
  v_project:=v_requested::uuid;

  v_answer:=jsonb_build_object('status','ok')
    ||(whimwren_private.project_board_content_v1(v_project,null,v_bodies)-'section_keys')
    ||jsonb_build_object('keys',coalesce((select jsonb_agg(jsonb_build_object('thumbprint',k.thumbprint,'label',k.label,
        'added_at',k.added_at,'last_used_at',k.last_used_at,'revoked_at',k.revoked_at) order by k.added_at,k.thumbprint)
      from whimwren_private.project_board_keys_v1 k where k.project_id=v_project and k.user_id=v_owner),'[]'::jsonb));
  if p_input ? 'history' then
    v_history:=p_input->>'history';
    v_answer:=v_answer||jsonb_build_object('history',coalesce((select jsonb_agg(jsonb_build_object('version',v.version,
        'kind',v.kind,'actor',v.actor,'note',v.note,'created_at',v.created_at) order by v.version desc)
      from whimwren_private.project_board_versions_v1 v
      where v.project_id=v_project and v.section_key=v_history),'[]'::jsonb));
    if p_input ? 'history_version' then
      v_answer:=v_answer||jsonb_build_object('history_body',(select v.body
        from whimwren_private.project_board_versions_v1 v where v.project_id=v_project and v.section_key=v_history
          and v.version=(p_input->>'history_version')::integer));
      if v_answer->>'history_body' is null then
        return whimwren_private.project_board_refused_v1(
          whimwren_private.project_board_reason_v1('section_not_found',v_history));
      end if;
    end if;
  end if;
  return v_answer;
end $$;

create function public.whimwren_project_board_section_set_v1(p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_owner uuid:=whimwren_private.authorization_owner_v12();
  v_requested text;
  v_answer jsonb;
begin
  if jsonb_typeof(p_input) is distinct from 'object'
    or exists(select 1 from jsonb_object_keys(p_input) k
      where k not in ('project_id','section_key','expected_version','note','body','locked','restore_version'))
    or jsonb_typeof(p_input->'project_id') is distinct from 'string'
    or jsonb_typeof(p_input->'section_key') is distinct from 'string'
    or not whimwren_private.project_board_int_v1(p_input->'expected_version')
    or (p_input ? 'note' and jsonb_typeof(p_input->'note') is distinct from 'string')
    or (select count(*) from jsonb_object_keys(p_input) k where k in ('body','locked','restore_version'))<>1
    or (p_input ? 'body' and jsonb_typeof(p_input->'body') is distinct from 'string')
    or (p_input ? 'locked' and jsonb_typeof(p_input->'locked') is distinct from 'boolean')
    or (p_input ? 'restore_version' and not whimwren_private.project_board_int_v1(p_input->'restore_version'))
  then raise exception 'invalid_input' using errcode='22023'; end if;
  v_requested:=lower(p_input->>'project_id');
  v_answer:=whimwren_private.project_board_owned_v1(v_owner,v_requested);
  if v_answer is not null then return v_answer; end if;
  return whimwren_private.project_board_write_v1(v_requested::uuid,v_owner,'owner','section',p_input,'{}'::jsonb);
end $$;

create function public.whimwren_project_board_key_set_v1(p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_owner uuid:=whimwren_private.authorization_owner_v12();
  v_requested text;
  v_answer jsonb;
  v_project uuid;
  v_print text;
  v_revoked timestamptz;
begin
  if jsonb_typeof(p_input) is distinct from 'object'
    or jsonb_typeof(p_input->'project_id') is distinct from 'string'
    or coalesce(p_input->>'action','') not in ('allow','revoke')
  then raise exception 'invalid_input' using errcode='22023'; end if;
  if p_input->>'action'='allow' then
    -- The fingerprint is computed here from the public key, never taken from the page.
    v_print:=whimwren_private.script_identity_thumbprint_v1(p_input->'public_jwk');
    if exists(select 1 from jsonb_object_keys(p_input) k where k not in ('project_id','action','public_jwk','label'))
      or v_print is null or jsonb_typeof(p_input->'label') is distinct from 'string'
      or length(p_input->>'label') not between 1 and 200
    then raise exception 'invalid_input' using errcode='22023'; end if;
  else
    if exists(select 1 from jsonb_object_keys(p_input) k where k not in ('project_id','action','thumbprint'))
      or coalesce(p_input->>'thumbprint','') !~ '^[0-9a-f]{64}$'
    then raise exception 'invalid_input' using errcode='22023'; end if;
    v_print:=p_input->>'thumbprint';
  end if;
  v_requested:=lower(p_input->>'project_id');
  v_answer:=whimwren_private.project_board_owned_v1(v_owner,v_requested);
  if v_answer is not null then return v_answer; end if;
  v_project:=v_requested::uuid;

  if p_input->>'action'='allow' then
    insert into whimwren_private.project_board_keys_v1 as k(project_id,thumbprint,public_jwk,label,user_id)
    values(v_project,v_print,p_input->'public_jwk',p_input->>'label',v_owner)
    on conflict (project_id,thumbprint) do update set label=excluded.label,user_id=excluded.user_id,revoked_at=null;
  else
    update whimwren_private.project_board_keys_v1 k set revoked_at=coalesce(k.revoked_at,pg_catalog.clock_timestamp())
      where k.project_id=v_project and k.thumbprint=v_print returning k.revoked_at into v_revoked;
    if not found then
      return whimwren_private.project_board_refused_v1(whimwren_private.project_board_reason_v1('key_not_allowed'));
    end if;
  end if;
  return jsonb_build_object('status','ok','thumbprint',v_print,'revoked_at',v_revoked);
end $$;

-- 4. The Worker's two calls for a signed script request ---------------------------------

create function public.whimwren_project_board_key_trust_v1(p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_jwk jsonb;
begin
  if jsonb_typeof(p_input) is distinct from 'object'
    or exists(select 1 from jsonb_object_keys(p_input) k where k not in ('project_id','thumbprint'))
    or coalesce(p_input->>'project_id','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    or coalesce(p_input->>'thumbprint','') !~ '^[0-9a-f]{64}$'
  then raise exception 'invalid_input' using errcode='22023'; end if;
  select k.public_jwk into v_jwk from whimwren_private.project_board_keys_v1 k
    where k.project_id=(p_input->>'project_id')::uuid and k.thumbprint=p_input->>'thumbprint' and k.revoked_at is null;
  if v_jwk is null then
    return whimwren_private.project_board_refused_v1(whimwren_private.project_board_reason_v1('key_not_allowed'));
  end if;
  return jsonb_build_object('status','ok','public_jwk',v_jwk);
end $$;

create function public.whimwren_project_board_key_rpc_v1(p_input jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_project uuid;
  v_user uuid;
  v_label text;
  v_op text;
  v_in jsonb;
  v_bodies jsonb;
  v_names text[];
  v_content jsonb;
  v_reasons jsonb:='[]'::jsonb;
  v_name text;
  v_allowed text[];
  v_item text[];
begin
  if jsonb_typeof(p_input) is distinct from 'object'
    or exists(select 1 from jsonb_object_keys(p_input) k where k not in ('project_id','thumbprint','op','input','bodies'))
    or coalesce(p_input->>'project_id','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    or coalesce(p_input->>'thumbprint','') !~ '^[0-9a-f]{64}$'
    or coalesce(p_input->>'op','') not in ('read','write','import','set_state')
    or jsonb_typeof(p_input->'input') is distinct from 'object'
    or jsonb_typeof(p_input->'bodies') is distinct from 'object'
  then raise exception 'invalid_input' using errcode='22023'; end if;
  v_project:=(p_input->>'project_id')::uuid;
  v_op:=p_input->>'op';
  v_in:=p_input->'input';
  v_bodies:=p_input->'bodies';

  -- Shape of the op's input.
  v_allowed:=case v_op when 'read' then array['sections','known_version']
    when 'set_state' then array['expected_version','state'] else array['expected_version','note','sections'] end;
  if exists(select 1 from jsonb_object_keys(v_in) k where not (k=any(v_allowed))) then
    raise exception 'invalid_input' using errcode='22023'; end if;
  if v_op='read' then
    if v_bodies<>'{}'::jsonb
      or (v_in ? 'known_version' and not whimwren_private.project_board_int_v1(v_in->'known_version'))
      or (v_in ? 'sections' and jsonb_typeof(v_in->'sections') is distinct from 'array')
    then raise exception 'invalid_input' using errcode='22023'; end if;
    if v_in ? 'sections' then
      if exists(select 1 from jsonb_array_elements(v_in->'sections') x where jsonb_typeof(x)<>'string') then
        raise exception 'invalid_input' using errcode='22023'; end if;
      select coalesce(array_agg(x),'{}') into v_names from jsonb_array_elements_text(v_in->'sections') x;
    end if;
  elsif v_op='set_state' then
    if v_bodies<>'{}'::jsonb or not whimwren_private.project_board_int_v1(v_in->'expected_version')
      or coalesce(v_in->>'state','') not in ('open','read_only','generic')
    then raise exception 'invalid_input' using errcode='22023'; end if;
  else
    if not whimwren_private.project_board_int_v1(v_in->'expected_version')
      or jsonb_typeof(v_in->'note') is distinct from 'string'
      or jsonb_typeof(v_in->'sections') is distinct from 'array'
    then raise exception 'invalid_input' using errcode='22023'; end if;
    v_item:=case v_op when 'write' then array['body_sha256','section_key']
      else array['body_sha256','emoji','locked','position','section_key','title','whole_file'] end;
    if jsonb_array_length(v_in->'sections')=0
      or exists(select 1 from jsonb_array_elements(v_in->'sections') x where jsonb_typeof(x)<>'object')
    then raise exception 'invalid_input' using errcode='22023'; end if;
    if exists(select 1 from jsonb_array_elements(v_in->'sections') x
        where (select array_agg(k order by k collate "C") from jsonb_object_keys(x) k) is distinct from v_item
          or jsonb_typeof(x->'section_key') is distinct from 'string' or x->>'section_key' !~ '^[a-z][a-z0-9_]*$'
          or jsonb_typeof(x->'body_sha256') is distinct from 'string' or x->>'body_sha256' !~ '^[0-9a-f]{64}$'
          or (v_op='import' and (not whimwren_private.project_board_int_v1(x->'position')
            or jsonb_typeof(x->'emoji') is distinct from 'string' or jsonb_typeof(x->'title') is distinct from 'string'
            or jsonb_typeof(x->'locked') is distinct from 'boolean'
            or jsonb_typeof(x->'whole_file') is distinct from 'boolean')))
      or (select count(distinct x->>'section_key') from jsonb_array_elements(v_in->'sections') x)
        <>jsonb_array_length(v_in->'sections')
      -- bodies names exactly the sections of the input, each a text.
      or (select count(*) from jsonb_object_keys(v_bodies))<>jsonb_array_length(v_in->'sections')
      or exists(select 1 from jsonb_array_elements(v_in->'sections') x
        where jsonb_typeof(v_bodies->(x->>'section_key')) is distinct from 'string')
    then raise exception 'invalid_input' using errcode='22023'; end if;
    -- Positions are compared only once each is known to be a number.
    if v_op='import' and (select count(distinct (x->>'position')::integer)
        from jsonb_array_elements(v_in->'sections') x)<>jsonb_array_length(v_in->'sections')
    then raise exception 'invalid_input' using errcode='22023'; end if;
  end if;

  -- The key is checked again here, and the update holds it against a revoke until this call ends.
  update whimwren_private.project_board_keys_v1 k set last_used_at=pg_catalog.clock_timestamp()
    where k.project_id=v_project and k.thumbprint=p_input->>'thumbprint' and k.revoked_at is null
      and exists(select 1 from auth.users u where u.id=k.user_id and u.deleted_at is null
        and coalesce(u.banned_until<=pg_catalog.clock_timestamp(),true))
    returning k.user_id,k.label into v_user,v_label;
  if not found then
    return whimwren_private.project_board_refused_v1(whimwren_private.project_board_reason_v1('key_not_allowed'));
  end if;
  if not exists(select 1 from public.whimwren_projects p
      where p.user_id=v_user and p.id=v_project and p.merged_into_project_id is null and p.dismissed_at is null
        and whimwren_private.project_is_recognized_v2(v_user,p.id)) then
    return whimwren_private.project_board_refused_v1(whimwren_private.project_board_reason_v1('project_not_found'));
  end if;

  if v_op<>'read' then
    return whimwren_private.project_board_write_v1(v_project,v_user,'key:'||v_label,v_op,v_in,v_bodies);
  end if;
  v_content:=whimwren_private.project_board_content_v1(v_project,v_names,null);
  if (v_in->>'known_version')::integer=(v_content->>'content_version')::integer then
    return jsonb_build_object('status','unchanged','project_id',v_project)
      ||(v_content-'sections'-'section_keys');
  end if;
  if v_content->'section_keys'<>'[]'::jsonb then
    foreach v_name in array coalesce(v_names,'{}') loop
      if not (v_content->'section_keys' ? v_name) then
        v_reasons:=v_reasons||whimwren_private.project_board_reason_v1('section_not_found',v_name);
      end if;
    end loop;
  end if;
  if jsonb_array_length(v_reasons)>0 then
    return whimwren_private.project_board_refused_v1(v_reasons,(v_content->>'content_version')::integer,
      v_content->>'board_state');
  end if;
  return jsonb_build_object('status','ok','project_id',v_project)||(v_content-'section_keys');
end $$;

-- 5. Old names and grants -----------------------------------------------------------

-- Every public function a client or gateway role can run has its old-name forwarder
-- (tests/retention-classes-db.test.mjs holds that for the whole database), with the same grants.
-- Only where the old name is free: a database still on the old names already has the function above under it.
do $old_names$ begin
  if pg_catalog.to_regprocedure('public.clued_project_board_sections_v1(jsonb)') is null then
    create function public.clued_project_board_sections_v1(p_input jsonb)
    returns jsonb language sql volatile as $$select public.whimwren_project_board_sections_v1($1)$$;
  end if;
  if pg_catalog.to_regprocedure('public.clued_project_board_section_set_v1(jsonb)') is null then
    create function public.clued_project_board_section_set_v1(p_input jsonb)
    returns jsonb language sql volatile as $$select public.whimwren_project_board_section_set_v1($1)$$;
  end if;
  if pg_catalog.to_regprocedure('public.clued_project_board_key_set_v1(jsonb)') is null then
    create function public.clued_project_board_key_set_v1(p_input jsonb)
    returns jsonb language sql volatile as $$select public.whimwren_project_board_key_set_v1($1)$$;
  end if;
  if pg_catalog.to_regprocedure('public.clued_project_board_key_trust_v1(jsonb)') is null then
    create function public.clued_project_board_key_trust_v1(p_input jsonb)
    returns jsonb language sql volatile as $$select public.whimwren_project_board_key_trust_v1($1)$$;
  end if;
  if pg_catalog.to_regprocedure('public.clued_project_board_key_rpc_v1(jsonb)') is null then
    create function public.clued_project_board_key_rpc_v1(p_input jsonb)
    returns jsonb language sql volatile as $$select public.whimwren_project_board_key_rpc_v1($1)$$;
  end if;
end $old_names$;

-- Written out one by one: a chain replayed on the old names translates whole names, not ones built in a loop.
revoke all on function whimwren_private.project_board_refused_v1(jsonb,integer,text) from public,anon,authenticated,service_role;
revoke all on function whimwren_private.project_board_reason_v1(text,text) from public,anon,authenticated,service_role;
revoke all on function whimwren_private.project_board_int_v1(jsonb) from public,anon,authenticated,service_role;
revoke all on function whimwren_private.project_board_body_ok_v1(text,boolean) from public,anon,authenticated,service_role;
revoke all on function whimwren_private.project_board_content_v1(uuid,text[],text[]) from public,anon,authenticated,service_role;
revoke all on function whimwren_private.project_board_edit_v1(uuid,text,text,boolean,text,text) from public,anon,authenticated,service_role;
revoke all on function whimwren_private.project_board_write_v1(uuid,uuid,text,text,jsonb,jsonb) from public,anon,authenticated,service_role;
revoke all on function whimwren_private.project_board_owned_v1(uuid,text) from public,anon,authenticated,service_role;
revoke all on function public.whimwren_project_board_sections_v1(jsonb) from public,anon,authenticated,service_role;
revoke all on function public.whimwren_project_board_section_set_v1(jsonb) from public,anon,authenticated,service_role;
revoke all on function public.whimwren_project_board_key_set_v1(jsonb) from public,anon,authenticated,service_role;
revoke all on function public.whimwren_project_board_key_trust_v1(jsonb) from public,anon,authenticated,service_role;
revoke all on function public.whimwren_project_board_key_rpc_v1(jsonb) from public,anon,authenticated,service_role;
revoke all on function public.clued_project_board_sections_v1(jsonb) from public,anon,authenticated,service_role;
revoke all on function public.clued_project_board_section_set_v1(jsonb) from public,anon,authenticated,service_role;
revoke all on function public.clued_project_board_key_set_v1(jsonb) from public,anon,authenticated,service_role;
revoke all on function public.clued_project_board_key_trust_v1(jsonb) from public,anon,authenticated,service_role;
revoke all on function public.clued_project_board_key_rpc_v1(jsonb) from public,anon,authenticated,service_role;
do $gateway_acl$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='clued_worker_gateway') then
    revoke all on table whimwren_private.project_board_sections_v1,whimwren_private.project_board_versions_v1,
      whimwren_private.project_board_keys_v1 from clued_worker_gateway;
    revoke all on function whimwren_private.project_board_refused_v1(jsonb,integer,text) from clued_worker_gateway;
    revoke all on function whimwren_private.project_board_reason_v1(text,text) from clued_worker_gateway;
    revoke all on function whimwren_private.project_board_int_v1(jsonb) from clued_worker_gateway;
    revoke all on function whimwren_private.project_board_body_ok_v1(text,boolean) from clued_worker_gateway;
    revoke all on function whimwren_private.project_board_content_v1(uuid,text[],text[]) from clued_worker_gateway;
    revoke all on function whimwren_private.project_board_edit_v1(uuid,text,text,boolean,text,text) from clued_worker_gateway;
    revoke all on function whimwren_private.project_board_write_v1(uuid,uuid,text,text,jsonb,jsonb) from clued_worker_gateway;
    revoke all on function whimwren_private.project_board_owned_v1(uuid,text) from clued_worker_gateway;
    revoke all on function public.whimwren_project_board_sections_v1(jsonb) from clued_worker_gateway;
    revoke all on function public.whimwren_project_board_section_set_v1(jsonb) from clued_worker_gateway;
    revoke all on function public.whimwren_project_board_key_set_v1(jsonb) from clued_worker_gateway;
    revoke all on function public.whimwren_project_board_key_trust_v1(jsonb) from clued_worker_gateway;
    revoke all on function public.whimwren_project_board_key_rpc_v1(jsonb) from clued_worker_gateway;
    revoke all on function public.clued_project_board_sections_v1(jsonb) from clued_worker_gateway;
    revoke all on function public.clued_project_board_section_set_v1(jsonb) from clued_worker_gateway;
    revoke all on function public.clued_project_board_key_set_v1(jsonb) from clued_worker_gateway;
    revoke all on function public.clued_project_board_key_trust_v1(jsonb) from clued_worker_gateway;
    revoke all on function public.clued_project_board_key_rpc_v1(jsonb) from clued_worker_gateway;
    grant execute on function public.whimwren_project_board_key_trust_v1(jsonb) to clued_worker_gateway;
    grant execute on function public.whimwren_project_board_key_rpc_v1(jsonb) to clued_worker_gateway;
    grant execute on function public.clued_project_board_key_trust_v1(jsonb) to clued_worker_gateway;
    grant execute on function public.clued_project_board_key_rpc_v1(jsonb) to clued_worker_gateway;
  end if;
end $gateway_acl$;
grant execute on function public.whimwren_project_board_sections_v1(jsonb) to authenticated;
grant execute on function public.whimwren_project_board_section_set_v1(jsonb) to authenticated;
grant execute on function public.whimwren_project_board_key_set_v1(jsonb) to authenticated;
grant execute on function public.clued_project_board_sections_v1(jsonb) to authenticated;
grant execute on function public.clued_project_board_section_set_v1(jsonb) to authenticated;
grant execute on function public.clued_project_board_key_set_v1(jsonb) to authenticated;
