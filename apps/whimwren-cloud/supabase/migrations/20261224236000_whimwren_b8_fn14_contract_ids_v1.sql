-- Whimwren rename B8, slices A and B (task 50f3fd20): 14 functions stop writing clued.* protocol strings.
--
-- Owner approvals 2026-12-24 21:21, 21:26 and 21:31 (UTC+8). New output says whimwren.<same>; stored rows keep the
-- old spelling and stay readable. Two input checks accept both spellings for now (the CI node sends
-- clued.ci-node-profile/1 until its own rename ships; context policies may still be submitted with the old schema).
--
-- Two of the functions build values whose hash is stored: currentness_vector (open continuity sessions keep
-- currentness_hash(vector) as restored_currentness_digest; each project's current checkpoint keeps the vector itself)
-- and projection_source_snapshot (projection heads and their record bindings keep its hash). In the same transaction,
-- and only for rows that matched the live value before the rename:
--   * open sessions: restored_currentness_digest is recomputed (the stored vector is left as it is);
--   * the checkpoint each context head points at: only committed_currentness_vector->'schema' is respelled;
--   * projection heads and their bindings: source_vector_digest is recomputed.
-- Rows that were already out of date stay out of date. Ended sessions, older checkpoints and audit receipts are history
-- and are not touched. Rows are chosen by these conditions, not by count. The old values are kept in
-- whimwren_private.b8_fn14_backup_v1 for a rollback migration.
--
-- Functions are patched in place, as in 20261224230000: only from the exact body production held on 2026-12-24 (md5 of
-- prosrc), every anchor must occur the stated number of times, and the result must have the stated md5. A body that
-- already has the result md5 is skipped, so the file can run again.
set local lock_timeout = '5s';
set local search_path = public, extensions;

-- Writers of the four tables wait for this transaction, so nothing is written with the old spelling in between.
lock table public.whimwren_continuity_sessions, public.whimwren_context_checkpoints, public.whimwren_context_heads,
  whimwren_private.projection_heads, whimwren_private.projection_record_bindings in share row exclusive mode;

create table if not exists whimwren_private.b8_fn14_backup_v1(
  kind text not null, row_key text not null, old_value jsonb not null, new_value jsonb,
  saved_at timestamptz not null default now(), primary key (kind, row_key));
revoke all on whimwren_private.b8_fn14_backup_v1 from public, anon, authenticated, service_role;

-- Which rows matched before the rename (old function bodies).
create temp table b8f_match on commit drop as
  select 'session'::text kind, s.id::text row_key, to_jsonb(s.restored_currentness_digest) old_value
    from public.whimwren_continuity_sessions s
   where s.ended_at is null and s.expires_at > now() and s.restored_currentness_digest is not null
     and s.restored_currentness_digest = whimwren_private.currentness_hash(
       whimwren_private.currentness_vector(s.user_id, s.context_key, s.binding_id))
  union all
  select 'checkpoint', c.id::text, c.committed_currentness_vector
    from public.whimwren_context_heads h join public.whimwren_context_checkpoints c on c.id = h.checkpoint_id
   where c.committed_currentness_vector is not null
     and c.committed_currentness_vector->>'schema' = 'clued.currentness-vector.v1'
     and c.committed_currentness_vector = whimwren_private.currentness_vector(c.user_id, c.context_key, c.binding_id)
  union all
  select 'projection_head', h.user_id::text || '/' || h.target_scope || '/' || h.projection_key,
         to_jsonb(h.source_vector_digest)
    from whimwren_private.projection_heads h
   where h.source_vector_digest = whimwren_private.currentness_hash(
       whimwren_private.projection_source_snapshot(h.user_id));
insert into b8f_match
  select 'projection_binding', b.record_id::text, to_jsonb(b.source_vector_digest)
    from whimwren_private.projection_record_bindings b
    join whimwren_private.projection_heads h
      on h.user_id = b.user_id and h.target_scope = b.target_scope and h.projection_key = b.projection_key
   where b.source_vector_digest = h.source_vector_digest
     and exists (select 1 from b8f_match m where m.kind = 'projection_head'
                  and m.row_key = h.user_id::text || '/' || h.target_scope || '/' || h.projection_key);

create or replace function pg_temp.b8f_patch(sig text, from_md5 text, to_md5 text, edits text[]) returns void
language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure); cur text; i integer := 1;
  -- Under the old names (a test database before the rename expand) every body prints clued_ identifiers, so the
  -- production md5 cannot match; there only the exact anchor counts guard the edit, as in 20261224230000.
  legacy boolean := to_regnamespace('whimwren' || '_private') is null;
begin
  select md5(prosrc) into cur from pg_proc where oid = sig::regprocedure;
  if not legacy and cur = to_md5 then return; end if;
  if legacy and position(edits[1] in body) = 0 and position(edits[2] in body) > 0 then return; end if;
  if not legacy and cur <> from_md5 then
    -- Applied already and changed again by a later file (a rerun of the chain): no anchor left, every replacement there.
    while i <= cardinality(edits) loop
      if position(edits[i] in body) > 0 or position(edits[i + 1] in body) = 0 then
        raise exception 'whimwren_b8f_body_changed: %', sig;
      end if;
      i := i + 3;
    end loop;
    return;
  end if;
  while i <= cardinality(edits) loop
    if (length(body) - length(replace(body, edits[i], ''))) <> length(edits[i]) * edits[i + 2]::integer then
      raise exception 'whimwren_b8f_anchor_mismatch: % / %', sig, left(edits[i], 80);
    end if;
    body := replace(body, edits[i], edits[i + 1]);
    i := i + 3;
  end loop;
  execute body;
  select md5(prosrc) into cur from pg_proc where oid = sig::regprocedure;
  if not legacy and cur <> to_md5 then raise exception 'whimwren_b8f_result_mismatch: % %', sig, cur; end if;
end $fn$;

-- Slice A
select pg_temp.b8f_patch($p$whimwren_private.ci_node_rebind_view_v1(uuid,uuid,jsonb,boolean)$p$,
  'cfc409c77c0ca08636c3f92d26d634e6', 'f6d91ce538d7b2d83918bf6e6aa2bd17', array[
  $p$'schema','clued.ci-node-binding-rebind/1'$p$, $p$'schema','whimwren.ci-node-binding-rebind/1'$p$, '1']);
-- The setting is set and read in the same transaction; both sides change together.
select pg_temp.b8f_patch($p$whimwren_private.custom_priority_apply_v1(whimwren_memories,integer,text,text,uuid,text,uuid,bigint)$p$,
  '559a8fc82b55a1119b2bb4939ea2eecf', '16f5dda73f96a58a733c142a0bc4eb48', array[
  $p$'clued.custom_priority_writer'$p$, $p$'whimwren.custom_priority_writer'$p$, '2']);
select pg_temp.b8f_patch($p$whimwren_private.m1_sync_record_priority()$p$,
  'dcde52f18238f8f2e432887f56a413ae', 'ccb5763e49a98c8bafa9a649a8aab295', array[
  $p$'clued.custom_priority_writer'$p$, $p$'whimwren.custom_priority_writer'$p$, '1']);
select pg_temp.b8f_patch($p$whimwren_private.projection_source_snapshot(uuid)$p$,
  '8637b0a73be8a102da6551f269ed6bc7', '9f81294279282174f9f134dab7e2e26f', array[
  $p$'schema','clued.projection-source-vector.v1'$p$, $p$'schema','whimwren.projection-source-vector.v1'$p$, '1']);
-- Advisory lock keys: transaction scoped, never stored.
select pg_temp.b8f_patch($p$whimwren_private.integration_evaluate_v1(uuid,timestamp with time zone)$p$,
  'bab4ae206ff0df3b8632bee2c69d3e49', '816f48b8380386d664540727253f0153', array[
  $p$'clued.integration.diagnostic:'$p$, $p$'whimwren.integration.diagnostic:'$p$, '1']);
select pg_temp.b8f_patch($p$whimwren_private.integration_claim_lock_id_v1(text,text)$p$,
  'e2e7ff5d9a9291e3d7fd8ab8a8df4fbe', 'fa35a5104aa89b53ca799544f9771da8', array[
  $p$'clued.integration.claim:'$p$, $p$'whimwren.integration.claim:'$p$, '1']);

-- Slice B
select pg_temp.b8f_patch($p$whimwren_private.context_pack_compile_v1(uuid,uuid,uuid,jsonb,text[])$p$,
  '90d9e5c8df6ca86c3a9adaece2bd1913', 'b5b2af9197af3bc47492608d57dd48db', array[
  $p$'schema','clued.context-pack.v1'$p$, $p$'schema','whimwren.context-pack.v1'$p$, '1']);
select pg_temp.b8f_patch($p$whimwren_private.context_policy_accept_core_v1(uuid,jsonb,text)$p$,
  'f86213fda9d4fe91be0f08b00391e28a', 'f90430feb8cca961f3e9c9ac45d286b0', array[
  $p$::integer,'clued.context-policy.v1',$p$, $p$::integer,'whimwren.context-policy.v1',$p$, '1']);
select pg_temp.b8f_patch($p$whimwren_private.context_policy_normalize_v1(uuid,jsonb)$p$,
  '5b22b8bb3ee3fe022430d0af0d6ccb1c', '6af0000da7492b8129af6571a6f604b8', array[
  $p$p_doc->'schema' is distinct from '"clued.context-policy.v1"'::jsonb$p$,
  $p$coalesce(p_doc->'schema' not in ('"whimwren.context-policy.v1"'::jsonb,'"clued.context-policy.v1"'::jsonb),true)$p$, '1',
  $p$'schema','clued.context-policy.v1'$p$, $p$'schema','whimwren.context-policy.v1'$p$, '1']);
select pg_temp.b8f_patch($p$whimwren_private.context_policy_view_v1(uuid,jsonb)$p$,
  '86d26e661eb21ac99e471f4e91d3f4c4', '751159c8691d0b2365292461be879f23', array[
  $p$'schema','clued.context-policy.v1'$p$, $p$'schema','whimwren.context-policy.v1'$p$, '1']);
select pg_temp.b8f_patch($p$whimwren_private.currentness_vector(uuid,text,uuid)$p$,
  'a7b6c73cd1c2968259e26b4ef8dd51f9', '41f51f53d38746b2ac98609aac568536', array[
  $p$'schema','clued.currentness-vector.v1'$p$, $p$'schema','whimwren.currentness-vector.v1'$p$, '1']);
select pg_temp.b8f_patch($p$whimwren_private.blocking_event_carriers_v1(uuid,text[],text[])$p$,
  '9890a783899b3d0d59cc4c1ff64d0338', '389686cf91a9110c4f5fe961e71f0639', array[
  $p$'schema','clued.blocking-event-carriers.v1'$p$, $p$'schema','whimwren.blocking-event-carriers.v1'$p$, '1']);
select pg_temp.b8f_patch($p$whimwren_private.candidate_record_body_v1(uuid,text,uuid,jsonb,uuid)$p$,
  '6b46c478e13aa004dee64e17de614104', 'ce04d5e46a532cd12b2f5c7e62e2a8ad', array[
  $p$'schema','clued.promotion.v1'$p$, $p$'schema','whimwren.promotion.v1'$p$, '1',
  $p$'schema','clued.knowledge-lineage.v1'$p$, $p$'schema','whimwren.knowledge-lineage.v1'$p$, '1']);
select pg_temp.b8f_patch($p$whimwren_private.ci_profile_v1(jsonb)$p$,
  'd6b40c72906e4a4cb0c9f4058ee42a43', 'a2701b6c23007cca4120477161066787', array[
  $p$p->>'schema'<>'clued.ci-node-profile/1')$p$,
  $p$p->>'schema' not in ('whimwren.ci-node-profile/1','clued.ci-node-profile/1'))$p$, '1']);

-- Stored policies keep the old schema_version; new ones are written with the new one.
do $c$
declare def text;
begin
  select pg_get_constraintdef(oid) into def from pg_constraint
   where conrelid = 'whimwren_private.context_policies'::regclass and conname = 'context_policies_schema_version_check';
  if def = $d$CHECK ((schema_version = 'clued.context-policy.v1'::text))$d$ then
    alter table whimwren_private.context_policies drop constraint context_policies_schema_version_check;
    alter table whimwren_private.context_policies add constraint context_policies_schema_version_check
      check (schema_version in ('whimwren.context-policy.v1', 'clued.context-policy.v1'));
  elsif def is distinct from $d$CHECK ((schema_version = ANY (ARRAY['whimwren.context-policy.v1'::text, 'clued.context-policy.v1'::text])))$d$ then
    raise exception 'whimwren_b8f_policy_check_changed: %', def;
  end if;
end $c$;

-- Rows that matched before now get the new value (new function bodies). Old values go to the backup first.
insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
  select kind, row_key, old_value from b8f_match on conflict (kind, row_key) do nothing;

update public.whimwren_continuity_sessions s
   set restored_currentness_digest = whimwren_private.currentness_hash(
         whimwren_private.currentness_vector(s.user_id, s.context_key, s.binding_id))
  from b8f_match m where m.kind = 'session' and m.row_key = s.id::text;

update public.whimwren_context_checkpoints c
   set committed_currentness_vector = jsonb_set(c.committed_currentness_vector, '{schema}',
         '"whimwren.currentness-vector.v1"'::jsonb)
  from b8f_match m where m.kind = 'checkpoint' and m.row_key = c.id::text;

update whimwren_private.projection_heads h
   set source_vector_digest = whimwren_private.currentness_hash(
         whimwren_private.projection_source_snapshot(h.user_id))
  from b8f_match m where m.kind = 'projection_head'
   and m.row_key = h.user_id::text || '/' || h.target_scope || '/' || h.projection_key;

update whimwren_private.projection_record_bindings b
   set source_vector_digest = h.source_vector_digest
  from b8f_match m, whimwren_private.projection_heads h
 where m.kind = 'projection_binding' and m.row_key = b.record_id::text
   and h.user_id = b.user_id and h.target_scope = b.target_scope and h.projection_key = b.projection_key;

update whimwren_private.b8_fn14_backup_v1 k set new_value = case k.kind
    when 'session' then (select to_jsonb(s.restored_currentness_digest) from public.whimwren_continuity_sessions s
                          where s.id::text = k.row_key)
    when 'checkpoint' then (select c.committed_currentness_vector from public.whimwren_context_checkpoints c
                             where c.id::text = k.row_key)
    when 'projection_head' then (select to_jsonb(h.source_vector_digest) from whimwren_private.projection_heads h
                                  where h.user_id::text || '/' || h.target_scope || '/' || h.projection_key = k.row_key)
    when 'projection_binding' then (select to_jsonb(b.source_vector_digest) from whimwren_private.projection_record_bindings b
                                     where b.record_id::text = k.row_key) end
  where k.new_value is null and exists (select 1 from b8f_match m where m.kind = k.kind and m.row_key = k.row_key);

-- Every row that matched before matches again; no function body names one of the replaced strings.
do $check$
declare n integer;
begin
  select count(*) into n from b8f_match m join public.whimwren_continuity_sessions s on m.kind = 'session' and s.id::text = m.row_key
   where s.restored_currentness_digest is distinct from whimwren_private.currentness_hash(
     whimwren_private.currentness_vector(s.user_id, s.context_key, s.binding_id));
  if n > 0 then raise exception 'whimwren_b8f_session_digest_mismatch: %', n; end if;
  select count(*) into n from b8f_match m join public.whimwren_context_checkpoints c on m.kind = 'checkpoint' and c.id::text = m.row_key
   where c.committed_currentness_vector is distinct from whimwren_private.currentness_vector(c.user_id, c.context_key, c.binding_id);
  if n > 0 then raise exception 'whimwren_b8f_checkpoint_vector_mismatch: %', n; end if;
  select count(*) into n from b8f_match m join whimwren_private.projection_heads h on m.kind = 'projection_head'
     and m.row_key = h.user_id::text || '/' || h.target_scope || '/' || h.projection_key
   where h.source_vector_digest is distinct from whimwren_private.currentness_hash(
     whimwren_private.projection_source_snapshot(h.user_id));
  if n > 0 then raise exception 'whimwren_b8f_projection_digest_mismatch: %', n; end if;
  if exists (select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace s on s.oid = p.pronamespace
      where s.nspname = 'whimwren' || '_private'
        and p.prosrc ~ 'clued\.(blocking-event-carriers\.v1|promotion\.v1|knowledge-lineage\.v1|ci-node-binding-rebind/1|context-pack\.v1|currentness-vector\.v1|custom_priority_writer|integration\.claim:|integration\.diagnostic:|projection-source-vector\.v1)') then
    raise exception 'whimwren_b8f_old_string_left';
  end if;
end $check$;

notify pgrst, 'reload schema';
