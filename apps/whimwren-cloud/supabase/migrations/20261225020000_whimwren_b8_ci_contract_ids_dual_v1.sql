-- Whimwren rename B8, independent CI contract ids, step 1 ("accept both").
--
-- Five database functions check a clued.independent-ci.<x> contract id that the resident CI program and scripts/ci
-- send. This file makes each of them accept whimwren.independent-ci.<x> (same suffix) as well. Senders are unchanged;
-- they switch in their own slices after this file is live, and a later file drops the clued.* form once no row or
-- request carries it.
--
-- * ci_green_record_valid_v1: green-ledger/1
-- * ci_node_heartbeat_v1: fleet-facts/1. The old comparison text is kept word for word (the fleet release probe in
--   work/independent-ci-resident-v1/rollout/fleet/release-migrations.mjs looks for it) and the new id is or-ed in.
-- * fleet_backfill_previous_v1: fleet-node-acceptance-request/1
-- * ci_train_command_v2: publication-identity/1 and job/3 in the independent identity of a publication.
-- * work_claim_independent_identity_valid_v1: publication-identity/1 and job/3, and the job id hash. The id is
--   sha256 of a JSON array whose first element is the contract id, so a job sent under the new id has another id.
--   The hash now takes the contract the job carries (already restricted to exactly one of the two ids above), so
--   either form verifies against its own id.
--
-- Switch-over: one job re-sent under the other id gets another job id, so another effect key and publication key.
-- * Train path: the train's effect_key is built from (pr, headSha, appId, checkName), not from the job id, so a second
--   publication for the same effect in the same generation is refused as ci_work_lease_stale.
-- * Work-claim path: work_claim_independent_begin_v1 dedupes by the effect key, which is built from the job id. So
--   the new work_claim_independent_other_name_v1 refuses a begin when the user already has a publication for the
--   same job under the other contract id: the same hashed job fields (repo, pr, headSha, baseSha, testSha, role,
--   sourceManifestSha256, attempt), the same app and the same check name. A same-name replay never matches it and
--   keeps the effect key path, and a retry is a new attempt, so it is another job. begin checks it after
--   work_claim_lock (a transaction advisory lock per user) and the claim row lock, so two near-simultaneous copies
--   run one after the other and only the first can insert. The guard only serves the switch-over: weigh dropping it
--   in the step that accepts only the whimwren.* ids.

-- Bodies are patched in place: each anchor must occur exactly the given number of times, or the file stops; a body
-- that already holds the replacement is skipped, so the file can run again. Nothing else changes and no row is
-- touched. The old definitions (and begin's) are saved in whimwren_private.b8_fn14_backup_v1 (kind b8ci_function, old_value
-- ->>'definition') first; to go back, a later file executes those saved definitions.
set local lock_timeout = '5s';
set local search_path = public, extensions;

insert into whimwren_private.b8_fn14_backup_v1(kind, row_key, old_value)
select 'b8ci_function', p.oid::regprocedure::text, jsonb_build_object('definition', pg_get_functiondef(p.oid))
from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'whimwren_private'
  and p.proname in ('ci_green_record_valid_v1','ci_node_heartbeat_v1','fleet_backfill_previous_v1',
                    'ci_train_command_v2','work_claim_independent_identity_valid_v1',
                    'work_claim_independent_begin_v1')
on conflict do nothing;

create or replace function pg_temp.b8ci_patch(sig text, anchor text, replacement text, times integer) returns void
language plpgsql as $fn$
declare body text := pg_get_functiondef(sig::regprocedure);
begin
  if (length(body) - length(replace(body, replacement, ''))) = length(replacement) * times then return; end if;
  if (length(body) - length(replace(body, anchor, ''))) <> length(anchor) * times then
    raise exception 'whimwren_b8ci_anchor_mismatch: % / %', sig, left(anchor, 80);
  end if;
  execute replace(body, anchor, replacement);
end $fn$;

-- green ledger record
select pg_temp.b8ci_patch($p$whimwren_private.ci_green_record_valid_v1(jsonb)$p$,
  $p$or r->'contract'<>'"clued.independent-ci.green-ledger/1"'::jsonb$p$,
  $p$or r->'contract' not in ('"clued.independent-ci.green-ledger/1"'::jsonb,'"whimwren.independent-ci.green-ledger/1"'::jsonb)$p$, 1);

-- node heartbeat facts
select pg_temp.b8ci_patch($p$whimwren_private.ci_node_heartbeat_v1(public.whimwren_agent_bindings,jsonb)$p$,
  $p$and v_facts->>'contract'='clued.independent-ci.fleet-facts/1'$p$,
  $p$and (v_facts->>'contract'='clued.independent-ci.fleet-facts/1' or v_facts->>'contract'='whimwren.independent-ci.fleet-facts/1')$p$, 1);

-- previous fleet seal backfill
select pg_temp.b8ci_patch($p$whimwren_private.fleet_backfill_previous_v1(whimwren_private.fleet_accepted_v1,text)$p$,
  $p$if request->>'contract' is distinct from 'clued.independent-ci.fleet-node-acceptance-request/1'$p$,
  $p$if (request->>'contract' is distinct from 'clued.independent-ci.fleet-node-acceptance-request/1' and request->>'contract' is distinct from 'whimwren.independent-ci.fleet-node-acceptance-request/1')$p$, 1);

-- train command: independent identity of a publication
select pg_temp.b8ci_patch($p$whimwren_private.ci_train_command_v2(whimwren_private.ci_nodes_v1,text,jsonb)$p$,
  $p$if payload#>>'{independent_identity,schema}' is distinct from 'clued.independent-ci.publication-identity/1'$p$,
  $p$if (payload#>>'{independent_identity,schema}' is distinct from 'clued.independent-ci.publication-identity/1' and payload#>>'{independent_identity,schema}' is distinct from 'whimwren.independent-ci.publication-identity/1')$p$, 1);
select pg_temp.b8ci_patch($p$whimwren_private.ci_train_command_v2(whimwren_private.ci_nodes_v1,text,jsonb)$p$,
  $p$or payload#>>'{independent_identity,job,contract}' is distinct from 'clued.independent-ci.job/3'$p$,
  $p$or (payload#>>'{independent_identity,job,contract}' is distinct from 'clued.independent-ci.job/3' and payload#>>'{independent_identity,job,contract}' is distinct from 'whimwren.independent-ci.job/3')$p$, 1);

-- work claim independent identity
select pg_temp.b8ci_patch($p$whimwren_private.work_claim_independent_identity_valid_v1(jsonb)$p$,
  $p$or v->>'schema' is distinct from 'clued.independent-ci.publication-identity/1'$p$,
  $p$or (v->>'schema' is distinct from 'clued.independent-ci.publication-identity/1' and v->>'schema' is distinct from 'whimwren.independent-ci.publication-identity/1')$p$, 1);
select pg_temp.b8ci_patch($p$whimwren_private.work_claim_independent_identity_valid_v1(jsonb)$p$,
  $p$if j->>'contract' is distinct from 'clued.independent-ci.job/3'$p$,
  $p$if (j->>'contract' is distinct from 'clued.independent-ci.job/3' and j->>'contract' is distinct from 'whimwren.independent-ci.job/3')$p$, 1);
select pg_temp.b8ci_patch($p$whimwren_private.work_claim_independent_identity_valid_v1(jsonb)$p$,
  $p$job_text:='["clued.independent-ci.job/3",'||$p$,
  $p$job_text:='['||to_jsonb(j->>'contract')::text||','||$p$, 1);

-- switch-over guard of the work-claim path (see the header)
create or replace function whimwren_private.work_claim_independent_other_name_v1(p_user_id uuid, p_identity jsonb)
returns boolean language sql stable set search_path = '' as $fn$
  select exists(select 1 from whimwren_private.work_claim_publications_v1 o
    where o.user_id = p_user_id and o.independent_identity is not null
      and o.independent_identity->'job'->>'contract' is distinct from p_identity->'job'->>'contract'
      and (o.independent_identity->'job')-array['contract','id','createdAt']
        = (p_identity->'job')-array['contract','id','createdAt']
      and o.independent_identity->'app_id' = p_identity->'app_id'
      and o.independent_identity->>'check_name' is not distinct from p_identity->>'check_name')
$fn$;
revoke all on function whimwren_private.work_claim_independent_other_name_v1(uuid,jsonb)
  from public, anon, authenticated, service_role, clued_worker_gateway;

select pg_temp.b8ci_patch($p$whimwren_private.work_claim_independent_begin_v1(text,jsonb)$p$,
  $p$  -- Track unguarded active publications too: a first handover must drain them.$p$,
  $p$  -- B8 switch-over: the same job under the other contract id is refused (under work_claim_lock and the claim lock).
  if whimwren_private.work_claim_independent_other_name_v1(b.user_id,identity) then
    return jsonb_build_object('status','rejected','error_code','work_claim_publication_idempotency_conflict'); end if;
  -- Track unguarded active publications too: a first handover must drain them.$p$, 1);

do $check$
declare b text;
begin
  b := pg_get_functiondef('whimwren_private.work_claim_independent_identity_valid_v1(jsonb)'::regprocedure);
  if b like '%["clued.independent-ci.job/3",%' or b not like '%whimwren.independent-ci.job/3%' then
    raise exception 'whimwren_b8ci_identity_not_dual';
  end if;
  b := pg_get_functiondef('whimwren_private.work_claim_independent_begin_v1(text,jsonb)'::regprocedure);
  if b not like '%work_claim_independent_other_name_v1(b.user_id,identity)%'
    or strpos(b, 'work_claim_lock(b.user_id)') = 0
    or strpos(b, 'work_claim_independent_other_name_v1') < strpos(b, 'for update')
    or strpos(b, 'work_claim_independent_other_name_v1') > strpos(b, 'insert into whimwren_private.work_claim_publications_v1') then
    raise exception 'whimwren_b8ci_begin_guard_missing';
  end if;
end $check$;
