// Disposable test databases only. Production's permanent issuer insert trigger provisions identity, never
// credentials. Legacy tests seed random issuer proofs directly; this explicit fixture grants those synthetic
// proofs so they can continue testing the unrelated storage/authorization contracts after step 2b.
import { fromLegacy, toLegacy } from './legacy-name-fixture.mjs';
export async function allowTestIssuerCredentials(client) {
  if (!(await client.query(`select to_regclass('whimwren_private.issuer_credentials_v1') is not null ready`)).rows[0].ready) return;
  await client.query(`
    create or replace function whimwren_private.test_issuer_credential_v1() returns trigger
    language plpgsql security definer set search_path='' as $$
    declare proof text; identity_id uuid;
    begin
      proof:=to_jsonb(new)->>case when tg_table_name='authorization_issuers_v12' then 'token_hash' else 'issuer_hash' end;
      select id into identity_id from whimwren_private.issuer_identities_v1 where kind=tg_argv[0] and legacy_key=proof;
      insert into whimwren_private.issuer_credentials_v1(issuer_id,generation,verifier,state,activated_at)
        values(identity_id,1,'cv1:'||encode(extensions.digest('clued.credential-verifier.v1:'||proof,'sha256'),'hex'),
          'active',clock_timestamp()) on conflict(issuer_id,generation) do nothing;
      return null;
    end $$;
    revoke all on function whimwren_private.test_issuer_credential_v1() from public,anon,authenticated,service_role;
    drop trigger if exists test_issuer_credential_v1 on whimwren_private.authorization_issuers_v12;
    create trigger test_issuer_credential_v1 after insert on whimwren_private.authorization_issuers_v12
      for each row execute function whimwren_private.test_issuer_credential_v1('authorization');
    drop trigger if exists test_issuer_credential_v1 on whimwren_private.storage_oauth_apps_v1;
    create trigger test_issuer_credential_v1 after insert on whimwren_private.storage_oauth_apps_v1
      for each row execute function whimwren_private.test_issuer_credential_v1('storage');
    insert into whimwren_private.issuer_credentials_v1(issuer_id,generation,verifier,state,activated_at)
      select i.id,1,'cv1:'||encode(extensions.digest('clued.credential-verifier.v1:'||i.legacy_key,'sha256'),'hex'),
        'active',clock_timestamp() from whimwren_private.issuer_identities_v1 i
      where not exists(select 1 from whimwren_private.issuer_credentials_v1 c where c.issuer_id=i.id)
      on conflict(issuer_id,generation) do nothing;
  `);
}

// Source checks follow the exact manifested wrapper to its business implementation. They never skip the
// assertion simply because a function acquired an authentication wrapper, and also work before step 2b.
export async function issuerBusinessDefinition(client,signature) {
  let selected=signature;
  if((await client.query(`select to_regclass('whimwren_private.issuer_function_sources_v1') is not null ready`)).rows[0].ready){
    // The catalog rows keep the historical clued_ signature, and regprocedure text omits public when visible;
    // accept every spelling of the same signature because after the expand the old cast no longer exists.
    const legacy=toLegacy(signature);
    const candidates=[...new Set([signature,legacy,signature.replace(/^public\./,''),legacy.replace(/^public\./,'')])];
    const source=(await client.query(`select signature,identity_name from whimwren_private.issuer_function_sources_v1
      where signature=any($1::text[])`,[candidates])).rows[0];
    if(source?.identity_name)selected=`whimwren_private.${source.identity_name}${fromLegacy(source.signature.slice(source.signature.indexOf('(')))}`;
  }
  return (await client.query(`select pg_get_functiondef(coalesce(to_regprocedure($1),to_regprocedure($2))) body`,
    [selected,toLegacy(selected)])).rows[0].body;
}
