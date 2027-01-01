-- Account Binding storage admission (Whimwren Task 611fcad3, Owner decision 07e3dff5): an authorized client of the
-- account uses its storage connections by the connection's account policy, with no per-client registration or
-- qualification.
--
-- A live OAuth authorization whose request has neither a reviewed link nor an inherited qualified lineage now gets an
-- ACCOUNT LINK: a derived row with registration_generation 0 and no review receipt. Nothing is written. Everything else
-- the evaluators check is unchanged: Binding, authorization and issuer lifecycle, account, master switch, connection,
-- account policy actions and expiry, root, profile, decisions, read classes, and every lineage or root deny.
--
-- The account link has a stable lineage so that an explicit deny stays in force when the client reconnects: by exact
-- redirect URI for a public https redirect (hosted connectors register a new client on every reconnect), else by
-- client ID. It is never a way around a registration of the same account for the same client or redirect URI: a
-- revoked capability still denies, and a lineage that carries a deny stays the lineage.
--
-- An account client is bounded by its own authorization, as it has no reviewed qualification: writing needs
-- context:write among the Binding's granted scopes, reading (inspect, read, read_content) context:read or
-- context:write. An audit-only or read-only grant never writes. Registered and inherited clients are unchanged.
--
-- Not covered: headless and pre-v12 Bindings have no authorization request and stay without storage access.
set local lock_timeout = '5s';
set local search_path = public, extensions;

create or replace function whimwren_private.storage_client_request_link_v3(p_request uuid)
returns setof whimwren_private.storage_client_request_links_v2
language plpgsql stable security definer set search_path='' as $$
declare reviewed whimwren_private.storage_client_request_links_v2; req whimwren_private.authorization_requests_v12;
  identity text; hosted boolean; related uuid[]; lineage uuid;
begin
  select * into reviewed from whimwren_private.storage_client_request_links_v2 where request_id=p_request;
  if found then return next reviewed; return; end if;
  select * into req from whimwren_private.authorization_requests_v12 where id=p_request;
  if not found or req.status is distinct from 'approved' then return; end if;
  identity:=whimwren_private.storage_client_redirect_identity_v3(p_request);
  if identity is not null then
    return query
      with anchor as (
        select g.* from whimwren_private.storage_client_capabilities_v2 cap
          join whimwren_private.storage_client_registrations_v2 g on g.lineage_id=cap.lineage_id and g.generation=cap.registration_generation
          where cap.state='active' and g.issuer_hash=req.issuer_hash and g.resource=req.resource and g.source_request_id is not null
            and whimwren_private.storage_client_redirect_identity_v3(g.source_request_id)=identity)
      select p_request,anchor.lineage_id,anchor.generation,whimwren_private.storage_client_request_digest_v2(p_request),
        anchor.review_receipt_id,anchor.source_metadata_digest,anchor.source_snapshot_sha256,anchor.source_evidence_id,anchor.source_snapshot
      from anchor where (select count(distinct lineage_id) from anchor)=1;
    if found then return; end if;
  end if;
  hosted:=whimwren_private.storage_client_redirect_eligible_v3(req.redirect_uri);
  -- Lineages this account already had reviewed for the same client or hosted redirect URI, whatever the scopes.
  select coalesce(array_agg(distinct g.lineage_id),'{}') into related
    from whimwren_private.storage_client_registrations_v2 g
    where g.issuer_hash=req.issuer_hash and g.resource=req.resource
      and (g.client_id=req.client_id or (hosted and exists(select 1 from whimwren_private.authorization_requests_v12 s
        where s.id=g.source_request_id and s.redirect_uri=req.redirect_uri)))
      and (exists(select 1 from whimwren_private.authorization_requests_v12 s
          where s.id=g.source_request_id and s.owner_id=req.owner_id)
        or exists(select 1 from whimwren_private.storage_client_request_links_v2 l
          join whimwren_private.authorization_requests_v12 q on q.id=l.request_id
          where l.lineage_id=g.lineage_id and q.owner_id=req.owner_id));
  -- Revoked qualification stays a refusal.
  if exists(select 1 from unnest(related) x(id)
      where exists(select 1 from whimwren_private.storage_client_capabilities_v2 k where k.lineage_id=x.id)
        and not exists(select 1 from whimwren_private.storage_client_capabilities_v2 k where k.lineage_id=x.id and k.state='active')) then
    return;
  end if;
  -- A related lineage with a deny stays the lineage, so that the evaluators apply that deny.
  select x.id into lineage from unnest(related) x(id)
    cross join lateral (select case
      when exists(select 1 from whimwren_private.storage_client_denies_v2 d
        where d.owner_id=req.owner_id and d.lineage_id=x.id and d.denied) then 1
      when exists(select 1 from whimwren_private.storage_root_denies_v2 d
        where d.owner_id=req.owner_id and d.lineage_id=x.id and d.denied) then 2
      when exists(select 1 from whimwren_private.storage_read_client_denies_v1 d
        where d.owner_id=req.owner_id and d.lineage_id=x.id and d.denied) then 3 end as rank) k
    where k.rank is not null order by k.rank,x.id limit 1;
  if lineage is null then
    lineage:=md5(jsonb_build_object('contract','whimwren.storage-account-client/1','owner',req.owner_id,
      'issuer',req.issuer_hash,'resource',req.resource,
      'redirect_uri',case when hosted then req.redirect_uri end,
      'client_id',case when hosted then null else req.client_id end)::text)::uuid;
  end if;
  return query select p_request,lineage,0::bigint,whimwren_private.storage_client_request_digest_v2(p_request),
    null::uuid,null::text,null::text,null::uuid,null::jsonb;
end $$;

-- The two current evaluators and the job history read required a registration and an active capability. Each body is
-- edited in place: every anchor must occur exactly once. Line endings are normalised first.
create function pg_temp.account_admission_patch(sig text, edits text[]) returns void
language plpgsql as $fn$
declare body text := replace(pg_get_functiondef(sig::regprocedure), chr(13), ''); i integer := 1; old text;
begin
  while i <= cardinality(edits) loop
    old := replace(edits[i], chr(13), '');
    if (length(body) - length(replace(body, old, ''))) <> length(old) then
      raise exception 'storage_account_admission_anchor_mismatch: % / %', sig, old;
    end if;
    body := replace(body, old, replace(edits[i + 1], chr(13), ''));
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
      'runtime_decision uuid; runtime_version bigint; account_client boolean;',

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
    if fn.code = 'storage_policy_denied' then
      edits := edits || array[
        '''registration_generation'',cap.registration_generation,',
        '''registration_generation'',coalesce(cap.registration_generation,0),',
        -- The snapshot, and so the connection list, offers a read-only account client no write level.
        '''actions'',to_jsonb(policy.actions));',
        '''actions'',to_jsonb(case when account_client and not coalesce(b.scopes && array[''context:write''],false)
      then array[''inspect''] else policy.actions end));'];
    end if;
    perform pg_temp.account_admission_patch(fn.sig, edits);
  end loop;

  perform pg_temp.account_admission_patch('whimwren_private.storage_job_history_v2(text,uuid,uuid,text)', array[
    's jsonb; expected_request jsonb;',
    's jsonb; expected_request jsonb; account_client boolean;',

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
end $migration$;

drop function pg_temp.account_admission_patch(text, text[]);

notify pgrst, 'reload schema';
