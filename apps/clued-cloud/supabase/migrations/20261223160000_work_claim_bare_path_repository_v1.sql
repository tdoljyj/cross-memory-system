-- Work claims: a bare path is a path in the registered repository.
--
-- Until now a bare write_set entry was compared with the path part of any
-- repo: resource, whatever repository that resource named
-- (20261002210000_work_claims_resource_kinds, GenericWorkClaim.v0.1 §2.3
-- item 2). So one live claim on repo:<owner>/<other repository>/** conflicted
-- with every bare-path claim in the account, and nobody could claim any file
-- of the repository the GitHub door checks.
--
-- The account already registers the one repository its doors act on:
-- release_identity_v1.repository (20261119130000_release_door_db_identity_v1).
-- Bare paths are what that repository's CI admission compares, so a bare path
-- now means a path in that repository:
--   * a repo: resource whose <owner>/<name> is the registered repository
--     (case-insensitive) is compared by its path part, as before;
--   * a repo: resource that names another repository, with no wildcard in
--     <owner>/<name>, does not overlap a bare path, with or without a path;
--   * a wildcard in <owner>/<name>, the registered repository with no path,
--     or no registered repository at all: the old conservative rule, "**".
-- repo: against repo:, other kinds, bare against bare and verify coverage are
-- unchanged. The two overlap functions read a table now, so they are STABLE.
-- Nothing else changes; the clued_private wrappers keep their bodies and get
-- the same volatility.

create or replace function whimwren_private.work_claim_repo_path_for_bare_v1(p_value text) returns text
language sql stable set search_path='' as $$
  select case
    when split_part(p_value,'/',1) ~ '\*' or split_part(p_value,'/',2) ~ '\*' then '**'
    when exists(select 1 from whimwren_private.release_identity_v1 r
        where lower(r.repository)<>lower(split_part(p_value,'/',1)||'/'||split_part(p_value,'/',2)))
      then null
    when split_part(p_value,'/',3)='' then '**'
    else whimwren_private.work_claim_repo_path(p_value) end
$$;

create or replace function whimwren_private.work_claim_resources_intersect(p_a text,p_b text) returns boolean
language plpgsql stable set search_path='' as $$
declare a text[]:=whimwren_private.work_claim_resource_split(p_a);
  b text[]:=whimwren_private.work_claim_resource_split(p_b); va text; vb text;
begin
  if a[1] is not distinct from b[1] then va:=a[2]; vb:=b[2];
  elsif a[1] is null and b[1]='repo' then va:=a[2]; vb:=whimwren_private.work_claim_repo_path_for_bare_v1(b[2]);
  elsif a[1]='repo' and b[1] is null then va:=whimwren_private.work_claim_repo_path_for_bare_v1(a[2]); vb:=b[2];
  else return false; end if;
  if va is null or vb is null then return false; end if;
  return va=vb or whimwren_private.work_claim_path_covered(va,array[vb])
    or whimwren_private.work_claim_path_covered(vb,array[va])
    or whimwren_private.work_claim_globs_intersect(va,vb);
end $$;

alter function whimwren_private.work_claim_paths_overlap(text[],text[]) stable;

do $$
begin
  if to_regprocedure('clued_private.work_claim_resources_intersect(text,text)') is not null then
    alter function clued_private.work_claim_resources_intersect(text,text) stable;
  end if;
  if to_regprocedure('clued_private.work_claim_paths_overlap(text[],text[])') is not null then
    alter function clued_private.work_claim_paths_overlap(text[],text[]) stable;
  end if;
end $$;

revoke all on function whimwren_private.work_claim_repo_path_for_bare_v1(text)
  from public,anon,authenticated,service_role;
