-- A credential stored as cv1 becomes cv2 when its proof is presented (20261231040000). The two issuers in use are
-- presented only when somebody connects a client or a storage job runs, which can take days. This lets the Worker's
-- schedule present them itself: the call proves the issuer exactly as every other issuer call does, returns only that
-- it was accepted, and changes nothing else.
--
-- Temporary: the migration that stops accepting cv1 drops this function.
create function public.whimwren_issuer_present_v1(p_issuer_hash text, p_kind text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
begin
  perform whimwren_private.issuer_resolve_identity_v1(p_issuer_hash, p_kind);
  return pg_catalog.jsonb_build_object('status', 'ok');
end $$;
revoke all on function public.whimwren_issuer_present_v1(text, text) from public, anon, authenticated, service_role;
grant execute on function public.whimwren_issuer_present_v1(text, text) to whimwren_worker_gateway;
