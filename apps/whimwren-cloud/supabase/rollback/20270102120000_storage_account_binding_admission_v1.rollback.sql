-- Rollback of 20270102120000_storage_account_binding_admission_v1: storage again needs a reviewed or inherited
-- client registration. Writes no data. Jobs submitted by account clients stay queued and are refused when run.
set local lock_timeout = '5s';
set local search_path = public, extensions;

CREATE OR REPLACE FUNCTION whimwren_private.storage_client_request_link_v3(p_request uuid)
 RETURNS SETOF whimwren_private.storage_client_request_links_v2
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare reviewed whimwren_private.storage_client_request_links_v2; req whimwren_private.authorization_requests_v12; identity text;
begin
  select * into reviewed from whimwren_private.storage_client_request_links_v2 where request_id=p_request;
  if found then return next reviewed; return; end if;
  select * into req from whimwren_private.authorization_requests_v12 where id=p_request;
  if not found or req.status is distinct from 'approved' then return; end if;
  identity:=whimwren_private.storage_client_redirect_identity_v3(p_request);
  if identity is null then return; end if;
  return query
    with anchor as (
      select g.* from whimwren_private.storage_client_capabilities_v2 cap
        join whimwren_private.storage_client_registrations_v2 g on g.lineage_id=cap.lineage_id and g.generation=cap.registration_generation
        where cap.state='active' and g.issuer_hash=req.issuer_hash and g.resource=req.resource and g.source_request_id is not null
          and whimwren_private.storage_client_redirect_identity_v3(g.source_request_id)=identity)
    select p_request,anchor.lineage_id,anchor.generation,whimwren_private.storage_client_request_digest_v2(p_request),
      anchor.review_receipt_id,anchor.source_metadata_digest,anchor.source_snapshot_sha256,anchor.source_evidence_id,anchor.source_snapshot
    from anchor where (select count(distinct lineage_id) from anchor)=1;
end $function$;

create function pg_temp.account_admission_patch_reversed(sig text, edits text[]) returns void
language plpgsql as $fn$
declare body text := replace(pg_get_functiondef(sig::regprocedure), chr(13), ''); i integer := 1; old text;
begin
  while i <= cardinality(edits) loop
    old := replace(edits[i + 1], chr(13), '');
    if (length(body) - length(replace(body, old, ''))) <> length(old) then
      raise exception 'storage_account_admission_anchor_mismatch: % / %', sig, old;
    end if;
    body := replace(body, old, replace(edits[i], chr(13), ''));
    i := i + 2;
  end loop;
  execute body;
end $fn$;

do $migration$
declare fn record; edits text[];
begin
  for fn in select * from (values
      ('whimwren_private.storage_policy_evaluate_v2(text,uuid,text,uuid)','storage_policy_denied',
        'case when p_action=''inspect'' then array[''context:read'',''context:write''] else array[''context:write''] end'),
      ('whimwren_private.storage_read_evaluate_v1(text,uuid,text)','storage_read_denied',
        'array[''context:read'',''context:write'']')) v(sig, code, scopes)
  loop
    edits := array[
      'runtime_decision uuid; runtime_version bigint;',
      'runtime_decision uuid; runtime_version bigint; account_client boolean; deny_keys uuid[]; deny_key uuid;',

      'perform whimwren_private.storage_client_guard_v2(owner_key,lineage_key,false);',
      'deny_keys:=whimwren_private.storage_client_deny_lineages_v1(request_key,lineage_key);
  foreach deny_key in array deny_keys loop perform whimwren_private.storage_client_guard_v2(owner_key,deny_key,false); end loop;',

      'storage_client_denies_v2 where owner_id=owner_key and lineage_id=lineage_key and denied',
      'storage_client_denies_v2 where owner_id=owner_key and lineage_id=any(deny_keys) and denied',

      '(lineage_id is null or lineage_id=lineage_key) and denied',
      '(lineage_id is null or lineage_id=any(deny_keys)) and denied',

      format($a$  select * into cap from whimwren_private.storage_client_capabilities_v2 where lineage_id=lineage_key and state='active' for share;
  if not found or cap.state<>'active' then raise exception '%s' using errcode='42501'; end if;$a$, fn.code),
      format($a$  account_client:=coalesce((select l.registration_generation=0 from whimwren_private.storage_client_request_link_v3(request_key) l),false);
  if account_client then
    if not coalesce(b.scopes && %s,false) then raise exception '%s' using errcode='42501'; end if;
  else
    select * into cap from whimwren_private.storage_client_capabilities_v2 where lineage_id=lineage_key and state='active' for share;
    if not found or cap.state<>'active' then raise exception '%s' using errcode='42501'; end if;
  end if;$a$, fn.scopes, fn.code, fn.code),

      'if not found or link.lineage_id is distinct from lineage_key or link.registration_generation is distinct from cap.registration_generation',
      'if (not account_client and not found) or link.lineage_id is distinct from lineage_key
    or link.registration_generation is distinct from (case when account_client then 0 else cap.registration_generation end)',

      'or registration.issuer_hash is distinct from req.issuer_hash or registration.resource is distinct from req.resource',
      'or (not account_client and (registration.issuer_hash is distinct from req.issuer_hash or registration.resource is distinct from req.resource))',

      'storage_client_request_matches_v3(req.id,registration.lineage_id,registration.generation,link.metadata_digest)',
      'storage_client_request_matches_v3(req.id,lineage_key,link.registration_generation,link.metadata_digest)',

      'or exists(select 1 from unnest(array[cap.receipt_id,registration.review_receipt_id,link.review_receipt_id]) rid',
      'or exists(select 1 from unnest(case when account_client then ''{}''::uuid[]
        else array[cap.receipt_id,registration.review_receipt_id,link.review_receipt_id] end) rid'
    ];
    if fn.code = 'storage_read_denied' then
      edits := edits || array[
        'lineage_id=lineage_key and class=p_class and denied',
        'lineage_id=any(deny_keys) and class=p_class and denied'];
    end if;
    if fn.code = 'storage_policy_denied' then
      edits := edits || array[
        '''registration_generation'',cap.registration_generation,',
        '''registration_generation'',coalesce(cap.registration_generation,0),',
        -- The snapshot, and so the connection list, offers a read-only account client no write level.
        '''actions'',to_jsonb(policy.actions));',
        '''actions'',to_jsonb(case when account_client and not coalesce(b.scopes && array[''context:write''],false)
      then array[''inspect''] else policy.actions end));'];
    end if;
    perform pg_temp.account_admission_patch_reversed(fn.sig, edits);
  end loop;

  perform pg_temp.account_admission_patch_reversed('whimwren_private.storage_job_history_v2(text,uuid,uuid,text)', array[
    's jsonb; expected_request jsonb;',
    's jsonb; expected_request jsonb; account_client boolean; deny_keys uuid[]; deny_key uuid;',

    'perform whimwren_private.storage_client_guard_v2(owner_key,lineage_key,false);',
    'deny_keys:=whimwren_private.storage_client_deny_lineages_v1(request_key,lineage_key);
  foreach deny_key in array deny_keys loop perform whimwren_private.storage_client_guard_v2(owner_key,deny_key,false); end loop;',

    'storage_client_denies_v2 where owner_id=owner_key and lineage_id=lineage_key and denied',
    'storage_client_denies_v2 where owner_id=owner_key and lineage_id=any(deny_keys) and denied',

    'root_folder_id=root_key and lineage_id=lineage_key and denied',
    'root_folder_id=root_key and lineage_id=any(deny_keys) and denied',

    'if not found or req.owner_id is distinct from owner_key or req.binding_id is distinct from b.id',
    'account_client:=coalesce(link.registration_generation=0,false);
  if (not account_client and not found)
    or (account_client and s->>''registration_generation'' is distinct from ''0'')
    or req.owner_id is distinct from owner_key or req.binding_id is distinct from b.id',

    'or link.lineage_id is distinct from lineage_key or link.registration_generation is distinct from registration.generation',
    'or link.lineage_id is distinct from lineage_key
    or (not account_client and link.registration_generation is distinct from registration.generation)',

    'or registration.issuer_hash is distinct from req.issuer_hash or registration.resource is distinct from req.resource',
    'or (not account_client and (registration.issuer_hash is distinct from req.issuer_hash or registration.resource is distinct from req.resource))',

    'storage_client_request_matches_v3(req.id,registration.lineage_id,registration.generation,link.metadata_digest)',
    'storage_client_request_matches_v3(req.id,lineage_key,link.registration_generation,link.metadata_digest)']);

  perform pg_temp.account_admission_patch_reversed('public.whimwren_storage_owner_manage_v2(jsonb)', array[
    'perform whimwren_private.storage_client_guard_v2(u,lineage,true);',

    'perform whimwren_private.storage_client_guard_v2(u,x.id,true) from (select lineage as id
    union select whimwren_private.storage_account_lineage_v1(a0.request_id) from whimwren_private.authorizations_v12 a0
      where a0.binding_id=(p_input->>''binding_id'')::uuid and a0.owner_id=u order by 1) x;',

    'if coalesce(deny.generation,0)<>expected or coalesce(deny.denied,false) then
    raise exception ''storage_owner_version_conflict'' using errcode=''40001''; end if;',

    'if coalesce(deny.generation,0)<>expected then
    raise exception ''storage_owner_version_conflict'' using errcode=''40001''; end if;
  -- An account client''s deny is written on the lineage of its own redirect URI, also when it is linked to a related one.
  if link.registration_generation=0 then
    lineage:=whimwren_private.storage_account_lineage_v1(a.request_id);
    select * into deny from whimwren_private.storage_client_denies_v2 where owner_id=u and lineage_id=lineage for update;
  end if;
  if coalesce(deny.denied,false) then
    raise exception ''storage_owner_version_conflict'' using errcode=''40001''; end if;']);

  perform pg_temp.account_admission_patch_reversed('public.whimwren_storage_read_access_v1(jsonb)', array[
    'perform whimwren_private.storage_client_guard_v2(u,lineage,true);',

    'perform whimwren_private.storage_client_guard_v2(u,x.id,true) from (select lineage as id
    union select whimwren_private.storage_account_lineage_v1(a0.request_id) from whimwren_private.authorizations_v12 a0
      where a0.binding_id=(p_input->>''binding_id'')::uuid and a0.owner_id=u order by 1) x;',

    'if coalesce(deny.generation,0)<>expected or coalesce(deny.denied,false)=(p_input->>''denied'')::boolean then
    raise exception ''storage_owner_version_conflict'' using errcode=''40001''; end if;',

    'if coalesce(deny.generation,0)<>expected then
    raise exception ''storage_owner_version_conflict'' using errcode=''40001''; end if;
  -- An account client''s deny is written on the lineage of its own redirect URI, also when it is linked to a related one.
  if link.registration_generation=0 and (p_input->>''denied'')::boolean then
    lineage:=whimwren_private.storage_account_lineage_v1(a.request_id);
    select * into deny from whimwren_private.storage_read_client_denies_v1 where owner_id=u and lineage_id=lineage and class=p_input->>''class'' for update;
  end if;
  if coalesce(deny.denied,false)=(p_input->>''denied'')::boolean then
    raise exception ''storage_owner_version_conflict'' using errcode=''40001''; end if;']);
end $migration$;

drop function pg_temp.account_admission_patch_reversed(text, text[]);

drop function whimwren_private.storage_client_deny_lineages_v1(uuid,uuid);
drop function whimwren_private.storage_account_lineage_v1(uuid);
drop function whimwren_private.storage_account_redirect_v1(text);

notify pgrst, 'reload schema';
