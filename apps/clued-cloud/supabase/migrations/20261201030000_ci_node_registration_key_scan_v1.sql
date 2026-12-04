-- Task 929cc6db: the node registration credential scan no longer reads the two public keys.
-- ci_jwk_v1 already holds each key to exactly kty/crv/x/y, EC/P-256, 43 base64url characters per
-- coordinate and no d, which leaves no room for a PEM block, a Bearer header, a database URL or a
-- fine-grained token. Scanning the random coordinates as text only refused about one registration in
-- 6,500 (a coordinate containing gho_ or ghp_ in any case). Every other field is still scanned, the
-- key checks still refuse with the same code, and the registration digest still covers the whole input.
-- Anchored rewrite of the current body (20261031170000 plus the 20261106150000 preference line), so
-- nothing else in it is restated.
do $patch$
declare
  target regprocedure:=to_regprocedure('public.clued_ci_node_registration_v1(jsonb)');
  anchor constant text:=$a$if p_input::text ~* '(-----BEGIN$a$;
  replacement constant text:=$r$if (p_input-array['identity_public_jwk','encryption_public_jwk'])::text ~* '(-----BEGIN$r$;
  body text;
begin
  if target is null then raise exception 'ci_registration_key_scan_function_missing'; end if;
  body:=pg_get_functiondef(target);
  if (length(body)-length(replace(body,anchor,'')))<>length(anchor) then
    raise exception 'ci_registration_key_scan_anchor_mismatch'; end if;
  execute replace(body,anchor,replacement);
end $patch$;
