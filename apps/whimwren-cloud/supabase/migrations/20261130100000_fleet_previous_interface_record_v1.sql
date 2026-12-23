-- The prepare-triggered preflight run replays the previous sealed package
-- before any migration and records its evidence here. The seal transaction
-- finds the row by candidate commit, migration tree and predecessor
-- acceptance; a changed predecessor is still refused.
create table clued_private.fleet_previous_interface_evidence_v1 (
  user_id uuid not null references auth.users(id) on delete cascade,
  repository text not null check (repository ~ '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'),
  candidate_commit text not null check (candidate_commit ~ '^[0-9a-f]{40}$'),
  migrations_sha256 text not null check (migrations_sha256 ~ '^[0-9a-f]{64}$'),
  previous_acceptance_sha256 text not null check (previous_acceptance_sha256 ~ '^[0-9a-f]{64}$'),
  evidence jsonb not null check (jsonb_typeof(evidence)='object'),
  run_id text not null check (run_id ~ '^[1-9][0-9]{0,19}$'),
  workflow_commit text not null check (workflow_commit ~ '^[0-9a-f]{40}$'),
  checked_at timestamptz not null,
  recorded_at timestamptz not null default clock_timestamp(),
  primary key (user_id,repository,candidate_commit,migrations_sha256,previous_acceptance_sha256)
);
alter table clued_private.fleet_previous_interface_evidence_v1 enable row level security;
revoke all on clued_private.fleet_previous_interface_evidence_v1 from public,anon,authenticated,service_role,clued_worker_gateway;

create function clued_private.fleet_previous_interface_record_v1(p_evidence jsonb)
returns jsonb language plpgsql volatile set search_path='' as $$
declare
  candidate jsonb:=p_evidence->'candidate';
  predecessor jsonb:=p_evidence->'previous';
  identity clued_private.release_identity_v1%rowtype;
  prior clued_private.fleet_accepted_v1%rowtype;
begin
  if jsonb_typeof(p_evidence) is distinct from 'object' or octet_length(p_evidence::text)>4096
      or jsonb_typeof(candidate) is distinct from 'object' or jsonb_typeof(predecessor) is distinct from 'object'
      or p_evidence->>'contract' is distinct from 'clued.fleet-previous-interface.v1'
      or p_evidence->>'status' is distinct from 'PASS'
      or coalesce(candidate->>'repository','') !~ '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'
      or coalesce(candidate->>'commit','') !~ '^[0-9a-f]{40}$'
      or p_evidence->>'workflowCommit' is distinct from candidate->>'commit'
      or coalesce(p_evidence->>'migrationsSha256','') !~ '^[0-9a-f]{64}$'
      or coalesce(p_evidence->>'runId','') !~ '^[1-9][0-9]{0,19}$'
      or coalesce(p_evidence->>'checkedAt','') !~ '^[0-9]{13}$'
      or coalesce(predecessor->>'commit','') !~ '^[0-9a-f]{40}$'
      or coalesce(predecessor->>'acceptanceSha256','') !~ '^[0-9a-f]{64}$' then
    raise exception 'fleet_previous_interface_evidence_mismatch' using errcode='22023'; end if;
  select * into identity from clued_private.release_identity_v1 where repository=candidate->>'repository';
  if not found then raise exception 'fleet_previous_interface_evidence_mismatch' using errcode='22023'; end if;
  perform pg_advisory_xact_lock(hashtextextended('fleet_delivery_seal_v1:'||(candidate->>'repository'),0));
  select * into prior from clued_private.fleet_accepted_v1
    where user_id=identity.user_id and repository=identity.repository and sealed_at is not null
      and clued_private.fleet_package_generation_v1(version)>=25
    order by version desc limit 1;
  if not found
      or predecessor->>'repository' is distinct from prior.repository
      or predecessor->>'version' is distinct from prior.version
      or predecessor->>'requestSha256' is distinct from prior.request_sha256
      or predecessor->>'archiveSha256' is distinct from prior.archive_sha256
      or predecessor->>'acceptanceSha256' is distinct from prior.acceptance_sha256
      or predecessor->>'commit'=candidate->>'commit'
      or predecessor->>'commit' is distinct from coalesce(prior.source_commit,predecessor->>'commit') then
    raise exception 'fleet_previous_interface_predecessor_changed' using errcode='40001'; end if;
  insert into clued_private.fleet_previous_interface_evidence_v1 as e
    (user_id,repository,candidate_commit,migrations_sha256,previous_acceptance_sha256,evidence,run_id,workflow_commit,checked_at)
    values (identity.user_id,identity.repository,candidate->>'commit',p_evidence->>'migrationsSha256',prior.acceptance_sha256,
      p_evidence,p_evidence->>'runId',p_evidence->>'workflowCommit',to_timestamp((p_evidence->>'checkedAt')::numeric/1000))
    on conflict (user_id,repository,candidate_commit,migrations_sha256,previous_acceptance_sha256) do update
      set evidence=excluded.evidence,run_id=excluded.run_id,workflow_commit=excluded.workflow_commit,
        checked_at=excluded.checked_at,recorded_at=clock_timestamp();
  return jsonb_build_object('status','recorded','candidateCommit',candidate->>'commit',
    'migrationsSha256',p_evidence->>'migrationsSha256','previousAcceptanceSha256',prior.acceptance_sha256);
end $$;

-- Same signature, so fleet_delivery_seal_v1 keeps calling it unchanged. A
-- caller that still carries inline evidence (the previous package's own
-- replayed tests) keeps the original checks; every other seal reads the row.
create or replace function clued_private.fleet_require_previous_interface_v1(p_input jsonb, p_accepted clued_private.fleet_accepted_v1)
returns jsonb language plpgsql stable set search_path='' as $$
declare
  proof jsonb:=p_input->'previousInterfaceEvidence';
  predecessor jsonb;
  prior clued_private.fleet_accepted_v1%rowtype;
  now_ms numeric:=extract(epoch from statement_timestamp())*1000;
begin
  select * into prior from clued_private.fleet_accepted_v1
    where user_id=p_accepted.user_id and repository=p_accepted.repository and sealed_at is not null
      and version<>p_accepted.version and clued_private.fleet_package_generation_v1(version)>=25
    order by version desc limit 1;
  if proof is null then
    if coalesce(p_input->>'migrationsSha256','') !~ '^[0-9a-f]{64}$'
        or coalesce(p_input->'candidate'->>'commit','') !~ '^[0-9a-f]{40}$' then
      raise exception 'fleet_previous_interface_evidence_required' using errcode='22023'; end if;
    select e.evidence into proof from clued_private.fleet_previous_interface_evidence_v1 e
      where e.user_id=p_accepted.user_id and e.repository=p_accepted.repository
        and e.candidate_commit=p_input->'candidate'->>'commit' and e.migrations_sha256=p_input->>'migrationsSha256'
        and e.previous_acceptance_sha256=prior.acceptance_sha256;
    if proof is null then
      if exists (select 1 from clued_private.fleet_previous_interface_evidence_v1 e
          where e.user_id=p_accepted.user_id and e.repository=p_accepted.repository
            and e.candidate_commit=p_input->'candidate'->>'commit' and e.migrations_sha256=p_input->>'migrationsSha256') then
        raise exception 'fleet_previous_interface_predecessor_changed' using errcode='40001'; end if;
      raise exception 'fleet_previous_interface_evidence_required' using errcode='22023'; end if;
  else
    if jsonb_typeof(proof) is distinct from 'object' or octet_length(proof::text)>4096 then
      raise exception 'fleet_previous_interface_evidence_required' using errcode='22023'; end if;
    if proof->>'contract' is distinct from 'clued.fleet-previous-interface.v1'
        or proof->>'status' is distinct from 'PASS'
        or proof->'candidate' is distinct from p_input->'candidate'
        or coalesce(proof->'candidate'->>'commit','') !~ '^[0-9a-f]{40}$'
        or proof->>'acceptanceSha256' is distinct from p_input->>'acceptanceSha256'
        or coalesce(proof->>'migrationsSha256','') !~ '^[0-9a-f]{64}$'
        or proof->>'migrationsSha256' is distinct from p_input->>'migrationsSha256'
        or coalesce(proof->>'workflowCommit','') !~ '^[0-9a-f]{40}$'
        or coalesce(proof->>'runId','') !~ '^[1-9][0-9]{0,19}$'
        or coalesce(proof->>'checkedAt','') !~ '^[0-9]{13}$' then
      raise exception 'fleet_previous_interface_evidence_mismatch' using errcode='22023'; end if;
    if (proof->>'checkedAt')::numeric not between now_ms-1800000 and now_ms+60000 then
      raise exception 'fleet_previous_interface_evidence_stale' using errcode='40001'; end if;
  end if;

  predecessor:=proof->'previous';
  if prior.version is null or clued_private.fleet_package_generation_v1(prior.version)>=clued_private.fleet_package_generation_v1(p_accepted.version)
      or predecessor->>'repository' is distinct from prior.repository
      or predecessor->>'version' is distinct from prior.version
      or predecessor->>'requestSha256' is distinct from prior.request_sha256
      or predecessor->>'archiveSha256' is distinct from prior.archive_sha256
      or predecessor->>'acceptanceSha256' is distinct from prior.acceptance_sha256
      or coalesce(predecessor->>'commit','') !~ '^[0-9a-f]{40}$'
      or predecessor->>'commit'=proof->'candidate'->>'commit'
      or (prior.previous_interface_evidence is not null and predecessor->>'commit'
        is distinct from prior.previous_interface_evidence->'candidate'->>'commit') then
    raise exception 'fleet_previous_interface_predecessor_changed' using errcode='40001'; end if;
  return proof;
end $$;

revoke all on function clued_private.fleet_previous_interface_record_v1(jsonb),
  clued_private.fleet_require_previous_interface_v1(jsonb,clued_private.fleet_accepted_v1)
  from public,anon,authenticated,service_role,clued_worker_gateway;
