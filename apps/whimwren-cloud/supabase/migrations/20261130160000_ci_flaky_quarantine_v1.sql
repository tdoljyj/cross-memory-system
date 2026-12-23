-- CI flaky tests: recorded, quarantined, released (Task 53bab9eb; plan
-- PLAN-cicd-endstate-v3-20261130 section 2.2 庚′; Owner Decision 3ba39ac0).
--
-- A job runs a failed command once more as before; a test that was red and
-- then green is "flaky" and the job writes its fingerprint (suite, file, test
-- path, failure fingerprint: knownKey of scripts/ci/ci-required-selection.mjs)
-- with its ::warning into a record. The train records each run's record here
-- after the run on S (that part waits for the train executor, 己′).
--
-- 1. clued_private.ci_flaky_runs_v1: one row per recorded run (source), so a
--    run is recorded once; the first recorded run is where history starts.
--    clued_private.ci_flaky_events_v1: one row per flaky or quarantined test
--    of a run.
-- 2. clued_private.ci_flaky_quarantine_v1: the list. One fingerprint on 3
--    different days (Beijing calendar days), the last of them within 3 days,
--    enters it ('auto') and opens a Clued defect; 3 days without a failure
--    (flaky or quarantined) release it and close the defect. Days counted for
--    entering start after the key's last release. Every entry of
--    scripts/ci/ci-known-failures.json is imported once as a 'manual' entry
--    (no defect: each already names its reason) and leaves by the same rule,
--    counted from the first recorded run.
-- 3. clued_private.ci_flaky_record_v1(input, now): the train's one call per
--    run, {source, at, events:[{kind,suite,file,path,fingerprint}]}. Not
--    granted to any API role: the train's database login calls it.
-- 4. public.clued_ci_flaky_quarantine_v1(): anyone reads the open entries,
--    anonymously, {entries:[{suite,file,path,fingerprint,origin}]}. A job
--    that cannot read it runs with an empty list.
--
-- The defect is a global KooYomi Note of note_kind DEFECT for the account of
-- the release identity (20261119130000), written through the M1 record path
-- the server's own writes use (as ci_failover_note_v1 of 20261031090000). A
-- defect that cannot be written or closed never stops the list: the entry
-- keeps the reason in defect_problem.

create table clued_private.ci_flaky_runs_v1 (
  source text primary key check (source ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$'),
  run_at timestamptz not null,
  recorded_at timestamptz not null
);

create table clued_private.ci_flaky_events_v1 (
  source text not null references clued_private.ci_flaky_runs_v1(source) on delete cascade,
  suite text not null,
  file text not null,
  test_path text[] not null,
  fingerprint text not null,
  kind text not null check (kind in ('flaky','quarantined')),
  at timestamptz not null,
  primary key (source,suite,file,test_path,fingerprint,kind)
);
create index ci_flaky_events_v1_key_idx on clued_private.ci_flaky_events_v1(suite,file,test_path,fingerprint,at);

create table clued_private.ci_flaky_quarantine_v1 (
  entry_id uuid primary key default gen_random_uuid(),
  suite text not null check (suite ~ '^[a-z0-9][a-z0-9-]*$'),
  file text not null check (file<>''),
  test_path text[] not null check (cardinality(test_path)>0),
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{16}$'),
  origin text not null check (origin in ('auto','manual')),
  reason text,
  entered_at timestamptz not null,
  released_at timestamptz,
  defect_record_id uuid references public.clued_memories(id) on delete set null,
  defect_problem text
);
create unique index ci_flaky_quarantine_v1_open_idx on clued_private.ci_flaky_quarantine_v1(suite,file,test_path,fingerprint)
  where released_at is null;

alter table clued_private.ci_flaky_runs_v1 enable row level security;
alter table clued_private.ci_flaky_events_v1 enable row level security;
alter table clued_private.ci_flaky_quarantine_v1 enable row level security;
revoke all on clued_private.ci_flaky_runs_v1,clued_private.ci_flaky_events_v1,clued_private.ci_flaky_quarantine_v1
  from public,anon,authenticated,service_role,clued_worker_gateway;

create view clued_private.ci_flaky_quarantine_list_v1 as
  select q.entry_id,q.suite,q.file,q.test_path,q.fingerprint,q.origin,q.entered_at,q.defect_record_id
  from clued_private.ci_flaky_quarantine_v1 q where q.released_at is null;
revoke all on clued_private.ci_flaky_quarantine_list_v1 from public,anon,authenticated,service_role,clued_worker_gateway;

-- Opens or closes an entry's defect. Never raises: what went wrong is kept in
-- defect_problem.
create function clued_private.ci_flaky_defect_v1(p_entry uuid,p_action text) returns void
language plpgsql volatile security definer set search_path='' as $$
declare q clued_private.ci_flaky_quarantine_v1%rowtype; m public.clued_memories%rowtype; v_owner uuid;
  v_input jsonb; v_result jsonb; v_error text; v_name text;
begin
  select * into q from clued_private.ci_flaky_quarantine_v1 x where x.entry_id=p_entry;
  if not found then return; end if;
  v_name:=q.file||' :: '||array_to_string(q.test_path,' > ');
  if p_action='open' then
    select i.user_id into v_owner from clued_private.release_identity_v1 i;
    if v_owner is null then
      update clued_private.ci_flaky_quarantine_v1 set defect_problem='release_identity_missing' where entry_id=p_entry;
      return;
    end if;
    v_input:=jsonb_build_object('operation','create','scope','global','record_type','note','record_schema_version',1,
      'lifecycle_status','active','authority','observed',
      'confidence_reason','Written by the CI flaky quarantine from its own events (entry '||p_entry::text||').',
      'source_refs','[]'::jsonb,
      'source_unavailable_reason','CI flaky quarantine entry '||p_entry::text||' (clued_private.ci_flaky_quarantine_v1).',
      'idempotency_key','ci-flaky-defect-open:'||p_entry::text,
      'mutation',jsonb_build_object(
        'title',left('CI 测试时好时坏，已自动隔离：'||v_name,120),
        'content','套件 '||q.suite||' 的测试 '||v_name||'（失败指纹 '||q.fingerprint||'）在 3 个不同日先红后绿，'
          ||'最近一次在 3 天内，已进隔离名单：照跑照记，红了不挡合入。连续 3 天无失败自动出名单并关闭本缺陷。'
          ||'修法：找出它时好时坏的原因并修掉。名单条目 '||p_entry::text||'。',
        'type_fields',jsonb_build_object('note_kind','DEFECT','ci_flaky_entry_id',p_entry,'suite',q.suite,'file',q.file,
          'test_path',to_jsonb(q.test_path),'fingerprint',q.fingerprint),
        'relations','{}'::jsonb));
  else
    if q.defect_record_id is null then return; end if;
    select * into m from public.clued_memories x where x.id=q.defect_record_id;
    -- Already closed (by hand or otherwise): nothing to close.
    if not found or m.lifecycle_status is distinct from 'active' then return; end if;
    v_owner:=m.user_id;
    v_input:=jsonb_build_object('operation','close','id',m.id,'base_version',m.version,'scope',m.canonical_scope,
      'record_type',m.record_type,'record_schema_version',m.record_schema_version,'lifecycle_status','completed',
      'authority','observed',
      'confidence_reason','Closed by the CI flaky quarantine: 3 days without a failure (entry '||p_entry::text||').',
      'idempotency_key','ci-flaky-defect-close:'||p_entry::text,
      'mutation',jsonb_build_object('closure_summary','连续 3 天无失败，已出隔离名单（条目 '||p_entry::text||'）。'));
  end if;
  begin
    v_result:=clued_private.record_mutation_with_terminal_guard(v_owner,null,v_input,clued_private.m1_sha256(v_input));
  exception when others then
    get stacked diagnostics v_error=message_text;
    update clued_private.ci_flaky_quarantine_v1 set defect_problem=p_action||': '||v_error where entry_id=p_entry;
    return;
  end;
  if v_result->>'status' is distinct from 'committed' then
    update clued_private.ci_flaky_quarantine_v1
      set defect_problem=p_action||': '||coalesce(v_result->>'error_code',v_result->>'status','failed') where entry_id=p_entry;
  elsif p_action='open' then
    update clued_private.ci_flaky_quarantine_v1 set defect_record_id=(v_result->'target_refs'->0->>'id')::uuid,
      defect_problem=null where entry_id=p_entry;
  end if;
end $$;

-- The train's call after a run on S. Returns {status, source, entered, released}.
create function clued_private.ci_flaky_record_v1(p_input jsonb,p_now timestamptz default clock_timestamp())
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_source text; v_at timestamptz; e jsonb; v_rows integer; v_first timestamptz; r record;
  v_id uuid; v_entered uuid[]:='{}'; v_released uuid[]:='{}';
begin
  if jsonb_typeof(p_input) is distinct from 'object' or jsonb_typeof(p_input->'source') is distinct from 'string'
      or (p_input->>'source') !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$'
      or jsonb_typeof(p_input->'at') is distinct from 'string' or jsonb_typeof(p_input->'events') is distinct from 'array'
      or p_now is null then
    raise exception 'ci_flaky_record_input_invalid' using errcode='22023';
  end if;
  begin
    v_at:=(p_input->>'at')::timestamptz;
  exception when others then
    raise exception 'ci_flaky_record_input_invalid' using errcode='22023';
  end;
  for e in select value from jsonb_array_elements(p_input->'events') loop
    if jsonb_typeof(e) is distinct from 'object' or (e->>'kind') is null or (e->>'kind') not in ('flaky','quarantined')
        or coalesce(e->>'suite','') !~ '^[a-z0-9][a-z0-9-]*$'
        or jsonb_typeof(e->'file') is distinct from 'string' or (e->>'file')=''
        or jsonb_typeof(e->'path') is distinct from 'array' or jsonb_array_length(e->'path')=0
        or exists(select 1 from jsonb_array_elements(e->'path') x where jsonb_typeof(x) is distinct from 'string')
        or coalesce(e->>'fingerprint','') !~ '^[0-9a-f]{16}$' then
      raise exception 'ci_flaky_record_input_invalid' using errcode='22023';
    end if;
  end loop;
  v_source:=p_input->>'source';
  perform pg_advisory_xact_lock(hashtextextended('clued-ci-flaky-quarantine',0));

  insert into clued_private.ci_flaky_runs_v1(source,run_at,recorded_at) values(v_source,v_at,p_now)
    on conflict (source) do nothing;
  get diagnostics v_rows=row_count;
  if v_rows=0 then
    return jsonb_build_object('status','replayed','source',v_source,'entered','[]'::jsonb,'released','[]'::jsonb);
  end if;
  insert into clued_private.ci_flaky_events_v1(source,suite,file,test_path,fingerprint,kind,at)
    select distinct v_source,x->>'suite',x->>'file',
      array(select t.v from jsonb_array_elements_text(x->'path') with ordinality t(v,n) order by t.n),
      x->>'fingerprint',x->>'kind',v_at
    from jsonb_array_elements(p_input->'events') x
    on conflict do nothing;

  -- In: this run's keys not on the list, on 3 different Beijing days since
  -- their last release, the last of them within 3 days.
  for r in
    select k.suite,k.file,k.test_path,k.fingerprint
    from (select distinct ev.suite,ev.file,ev.test_path,ev.fingerprint from clued_private.ci_flaky_events_v1 ev
      where ev.source=v_source) k
    where not exists(select 1 from clued_private.ci_flaky_quarantine_v1 q where q.released_at is null
        and q.suite=k.suite and q.file=k.file and q.test_path=k.test_path and q.fingerprint=k.fingerprint)
      and (select count(distinct ((ev.at at time zone 'UTC')+interval '8 hours')::date)>=3
            and max(ev.at)>=p_now-interval '3 days'
          from clued_private.ci_flaky_events_v1 ev
          where ev.suite=k.suite and ev.file=k.file and ev.test_path=k.test_path and ev.fingerprint=k.fingerprint
            and ev.at>coalesce((select max(q.released_at) from clued_private.ci_flaky_quarantine_v1 q
              where q.suite=k.suite and q.file=k.file and q.test_path=k.test_path and q.fingerprint=k.fingerprint),
              '-infinity'::timestamptz))
    order by 1,2,3,4
  loop
    insert into clued_private.ci_flaky_quarantine_v1(suite,file,test_path,fingerprint,origin,entered_at)
      values(r.suite,r.file,r.test_path,r.fingerprint,'auto',p_now) returning entry_id into v_id;
    perform clued_private.ci_flaky_defect_v1(v_id,'open');
    v_entered:=v_entered||v_id;
  end loop;

  -- Out: open entries without a failure for 3 days, counted from the latest of
  -- entering, the last failure and the first recorded run.
  select min(x.recorded_at) into v_first from clued_private.ci_flaky_runs_v1 x;
  for r in
    select q.entry_id from clued_private.ci_flaky_quarantine_v1 q
    where q.released_at is null
      and greatest(q.entered_at,v_first,coalesce((select max(ev.at) from clued_private.ci_flaky_events_v1 ev
        where ev.suite=q.suite and ev.file=q.file and ev.test_path=q.test_path and ev.fingerprint=q.fingerprint),
        '-infinity'::timestamptz))<p_now-interval '3 days'
    order by q.entered_at,q.entry_id
  loop
    update clued_private.ci_flaky_quarantine_v1 set released_at=p_now where entry_id=r.entry_id;
    perform clued_private.ci_flaky_defect_v1(r.entry_id,'close');
    v_released:=v_released||r.entry_id;
  end loop;
  return jsonb_build_object('status','recorded','source',v_source,'entered',to_jsonb(v_entered),'released',to_jsonb(v_released));
end $$;

create function public.clued_ci_flaky_quarantine_v1()
returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object('entries',coalesce(jsonb_agg(jsonb_build_object('suite',l.suite,'file',l.file,
      'path',to_jsonb(l.test_path),'fingerprint',l.fingerprint,'origin',l.origin)
    order by l.suite,l.file,l.test_path,l.fingerprint),'[]'::jsonb))
  from clued_private.ci_flaky_quarantine_list_v1 l
$$;

revoke all on function clued_private.ci_flaky_defect_v1(uuid,text),clued_private.ci_flaky_record_v1(jsonb,timestamptz)
  from public,anon,authenticated,service_role,clued_worker_gateway;
revoke all on function public.clued_ci_flaky_quarantine_v1() from public,anon,authenticated,service_role,clued_worker_gateway;
grant execute on function public.clued_ci_flaky_quarantine_v1() to anon;

-- The entries of scripts/ci/ci-known-failures.json at this migration, once, as manual entries.
insert into clued_private.ci_flaky_quarantine_v1(suite,file,test_path,fingerprint,origin,reason,entered_at)
select k.key,e->>'file',array(select t.v from jsonb_array_elements_text(e->'path') with ordinality t(v,n) order by t.n),
  e->>'fingerprint','manual',e->>'reason',clock_timestamp()
from jsonb_each($clued_known_failures$
{
"admission-self-tests":[],
"clued-cloud":[
{"file":"apps/clued-cloud/tests/integration-runtime-gate-evidence.test.mjs","path":["end to end over the Worker suite: the evidence document and its commit checks"],"fingerprint":"6d5668848c0a4b21","reason":"verdict and fail-closed fixtures differ from the evidence document"},
{"file":"apps/clued-cloud/tests/integration-runtime-gate-evidence.test.mjs","path":["fail closed: skipped tests, parent containers, uncovered parts, unknown IDs, retired drift, a crashed runner"],"fingerprint":"0d0bf6d4e6ade604","reason":"verdict and fail-closed fixtures differ from the evidence document"},
{"file":"apps/clued-cloud/tests/integration-runtime-gate-evidence.test.mjs","path":["verdict rules: PASS needs every owned ID PASS or RETIRED; FAIL wins; a missing ID is NOT_EVALUATED"],"fingerprint":"3868fa393b8ca547","reason":"verdict and fail-closed fixtures differ from the evidence document"},
{"file":"apps/clued-cloud/tests/resource-center-daily-install.test.mjs","path":["actual Windows launcher forwards UTF-8 OS stdin and PowerShell pipeline only after activation"],"fingerprint":"eae9ebe49eea2267","reason":"fails on main"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["a bundle whose pdf.js worker lacks the decode guard refuses every PDF (storage_read_unavailable)"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["a bundle whose pdf.js worker lacks the font-program patch marker refuses every PDF (storage_read_unavailable)"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 1 000 codespace ranges and a 200 KB string pass the scan limit"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 1 KB CIDFont with /W [-30000000 0 500]"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 1 KB CIDFont with /W [0 30000000 500]"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 1 KB Identity-V CIDFont with /W2 [0 30000000 -1000 500 880]"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 1 KB non-Adobe CIDFont without ToUnicode and /LastChar 30000000"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 1.4 KB ToUnicode with one <000000> <FFFFFF> bfrange (CMap range bomb)"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 1.4 KB ToUnicode with one 16 M-code cidrange"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 1.4 KB ToUnicode with one bfchar <00FFFFFF>"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 1.6 KB FontFile2 stream with /Filter /DCTDecode claiming a 30000 x 30000 image"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 1.6 KB ToUnicode stream with /Filter /DCTDecode claiming a 30000 x 30000 image"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 10 MB xref table of 500 000 entries passes the xref limit"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 100 Identity fonts without ToUnicode (65 KB) pass the glyph limit"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 100 MB operator bomb (about 100 KB file)"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 12 KB encoding CMap of 400 000 codespace ranges and a 200 KB string"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 20 dense kerned text pages extract whole"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 200 MB ToUnicode CMap bomb (native DecompressionStream)"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 200 references to one 1 MB stream"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 220 000 separately positioned text runs pass the text-item limit"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 3 CIDFonts with a 7 MiB CIDToGIDMap each"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 30 Identity fonts without ToUnicode stay inside the glyph limit"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 300 MB text bomb (about 1 MB file)"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 4 codespace ranges and a 200 KB string still read"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 40 CIDFonts whose /W and /W2 each span all 65 536 CIDs pass the glyph limit"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 562 B xref stream with /W [0 0 0] /Size 10 000 000"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 6 CIDFonts with /W [0 4000000 500] each"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 6 form XObjects of 7 MiB `q Q` each stop at the call's deadline"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 6 MB xref table of 300 000 entries still reads"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 60 000 x 33 extra numeric operands before `n` (nonProcessedArgs keeps only the last 33)"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 7 MB operator bomb inside the decode limits ends by the token limit or completes"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 7 MB single string"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 7 MB text bomb stops at the 256 KiB text limit"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 714 B object stream with /N 10 000 000"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: 9 KB xref stream with /W [1 0 0] over 9 MB of Flate zeros"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: a Catalog just under the object limit still fits"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: a one-entry object stream still reads"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: a sparse bfrange just under the CMap limit still fits"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: A: 8 KB page, [ [<<>> x 250 000] x 8 ] TJ"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: an object stream header of 200 000 entries passes the object limit"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: an operand just under the object limit still fits"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: B: 8 KB page, [ [[] x 250 000] x 16 ] TJ"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: C: 4 MB uncompressed Catalog /Junk of 1 M empty dictionaries (xref path)"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: eight predefined CJK fonts pass the CMap limit"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: FontFile2 CIDFontType2 with the same program is never parsed"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: FontFile2 TrueType with 65 535 glyphs of 26 points and 65 535 hmtx entries is never parsed"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: FontFile3 CIDFontType0C with the same program is never parsed"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: FontFile3 Type1C with 65 535 charstrings of 30 lines is never parsed"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: four predefined CJK fonts (bundled CMaps) stay inside the CMap limit"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: H2: 7.8 KB page, 26 operands of 70 000 <<>> each before one TJ"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: I2: 7.9 KB page, ([<<>> x 70 000] n) x 26 (extra operands kept in nonProcessedArgs)"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: I3: 3.4 KB page, ([<<>> x 70 000] n) x 10, then text"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: K: 49 KB page drawing 6 form XObjects of 7.8 MiB ([<<>> x 70 000] n) lines each"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: many small bfranges that together pass the CMap limit"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: S: 8.5 KB page, [ (a x 200 000) x 40 ] TJ"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: ToUnicode stream with /Filter /CCITTFaxDecode decodes nothing"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: ToUnicode stream with /Filter /JBIG2Decode decodes nothing"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: ToUnicode stream with /Filter /JPXDecode decodes nothing"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: Type3 CharProc keeping 2 M `1 w` operators in its operator list"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: Type3 CharProc keeping 26 d operands of 70 000 <<>> each in its operator list"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: Type3 CharProc with one path of 1.4 M lineto"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"apps/clued-cloud/tests/resource-center-storage-read-pdf-bounds.test.mjs","path":["bounded under a 64 MB heap: xref stream whose /Size is longer than its data"],"fingerprint":"1e491fc761f2950a","reason":"Windows only: child process URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME); expected to pass on Linux"},
{"file":"scripts/ci/clued-gated-proof-runtime.test.mjs","path":["active22 is preserved while the predecessor fixture reconstructs exactly thirteen plus readonly seven"],"fingerprint":"54164e09f028bb7c","reason":"gated-proof runtime fixtures no longer match the registered Source on main"},
{"file":"scripts/ci/clued-gated-proof-runtime.test.mjs","path":["all seven future consumers and five existing workflows fit the unchanged request budget with empty native membership"],"fingerprint":"563161d698eff030","reason":"gated-proof runtime fixtures no longer match the registered Source on main"}]}
$clued_known_failures$::jsonb) k,jsonb_array_elements(k.value) e;

notify pgrst,'reload schema';
