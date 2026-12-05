set local lock_timeout='5s';
-- CI trace retention v1 (PLAN-ci-trace-retention-20261205 §3.1): four rules, discovered by name by the
-- existing daily retention_sweep_v1. Each rule deletes only what is due, in a bounded batch (5000 rows per
-- table per run), and returns the row count. No stock cleanup, no index, no cron change here.

-- A rule is clued_private.retention_rule_<name>_v<n>(timestamptz) returns integer: it removes what is due
-- at that time, in a bounded batch, and returns the row count. A rule that finds nothing writes nothing.

-- 1. Execution admissions: an ended claim (RELEASED/EXPIRED/SUPERSEDED for more than 35 days) keeps only
--    the newest admission of each (claim_id, repository, target_branch, lower(pr_ref)) group; a null pr_ref
--    is its own group. Rows referenced by ci_jobs_v1.admission_id are never removed.
create function clued_private.retention_rule_execution_admissions_v1(p_at timestamptz)
returns integer language sql set search_path='' as $$
  with removed as (
    delete from clued_private.work_claim_execution_admissions_v1
     where admission_id in (
       select admission_id from (
         select a.admission_id,
                row_number() over (
                  partition by a.claim_id, a.repository, a.target_branch, lower(a.pr_ref)
                  order by a.created_at desc, a.admission_id desc) as rn
           from clued_private.work_claim_execution_admissions_v1 a
           join clued_private.work_claims_v1 c on c.claim_id = a.claim_id
          where c.status in ('RELEASED','EXPIRED','SUPERSEDED')
            and c.updated_at < p_at - interval '35 days'
            and not exists (
              select 1 from clued_private.ci_jobs_v1 j
               where j.admission_id = a.admission_id)
       ) t
       where t.rn > 1
       limit 5000)
    returning 1)
  select count(*)::integer from removed
$$;

-- 2. CI expired effects: nonce ledger, result index and sealed drop each expire 35 days after expires_at.
create function clued_private.retention_rule_ci_expired_effects_v1(p_at timestamptz)
returns integer language sql set search_path='' as $$
  with nonce as (
    delete from clued_private.ci_nonce_ledger_v1
     where nonce_id in (select nonce_id from clued_private.ci_nonce_ledger_v1
                         where expires_at < p_at - interval '35 days'
                         limit 5000)
    returning 1),
  result as (
    delete from clued_private.ci_result_index_v1
     where result_id in (select result_id from clued_private.ci_result_index_v1
                          where expires_at < p_at - interval '35 days'
                          limit 5000)
    returning 1),
  sealed as (
    delete from clued_private.ci_sealed_drop_v1
     where drop_id in (select drop_id from clued_private.ci_sealed_drop_v1
                        where expires_at < p_at - interval '35 days'
                        limit 5000)
    returning 1)
  select (select count(*) from nonce)::integer
       + (select count(*) from result)::integer
       + (select count(*) from sealed)::integer
$$;

-- 3. Storage attempts: terminal refresh attempts and directory probes expire 35 days after expires_at.
create function clued_private.retention_rule_storage_attempts_v1(p_at timestamptz)
returns integer language sql set search_path='' as $$
  with refresh as (
    delete from clued_private.storage_refresh_attempts_v1
     where id in (select id from clued_private.storage_refresh_attempts_v1
                   where state in ('committed','failed','superseded')
                     and expires_at < p_at - interval '35 days'
                   limit 5000)
    returning 1),
  probe as (
    delete from clued_private.storage_directory_probes_v1
     where id in (select id from clued_private.storage_directory_probes_v1
                   where expires_at < p_at - interval '35 days'
                   limit 5000)
    returning 1)
  select (select count(*) from refresh)::integer
       + (select count(*) from probe)::integer
$$;

-- 4. Projection refresh attempts: a finished or started attempt older than 35 days is removed.
create function clued_private.retention_rule_projection_refresh_attempts_v1(p_at timestamptz)
returns integer language sql set search_path='' as $$
  with removed as (
    delete from clued_private.projection_refresh_attempts
     where id in (select id from clued_private.projection_refresh_attempts
                   where coalesce(finished_at, started_at) < p_at - interval '35 days'
                   limit 5000)
    returning 1)
  select count(*)::integer from removed
$$;

revoke all on function
  clued_private.retention_rule_execution_admissions_v1(timestamptz),
  clued_private.retention_rule_ci_expired_effects_v1(timestamptz),
  clued_private.retention_rule_storage_attempts_v1(timestamptz),
  clued_private.retention_rule_projection_refresh_attempts_v1(timestamptz)
  from public, anon, authenticated, service_role;
