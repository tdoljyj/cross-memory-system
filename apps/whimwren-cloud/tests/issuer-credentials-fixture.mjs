// Disposable test databases only. Production's permanent issuer insert trigger provisions identity, never
// credentials. Legacy tests seed random issuer proofs directly; this explicit fixture grants those synthetic
// proofs so they can continue testing the unrelated storage/authorization contracts after step 2b. The verifier is written in the
// current form (cv2), or as cv1 on a chain that stops before cv2 exists. The cv1 prefix is split in the stored trigger, because
// migrations refuse to leave a function that names it.
import { fromLegacy, toLegacy } from './legacy-name-fixture.mjs';
export async function allowTestIssuerCredentials(client) {
  if (!(await client.query(`select to_regclass('whimwren_private.issuer_credentials_v1') is not null ready`)).rows[0].ready) return;
  const cv2 = (await client.query(`select to_regprocedure('whimwren_private.credential_verifier_v2(text)') is not null ready`)).rows[0].ready;
  const verifier = (proof) => cv2 ? `'cv2:'||encode(extensions.digest('whimwren.credential-verifier.v2:'||${proof},'sha256'),'hex')`
    : `'cv1:'||encode(extensions.digest('clued.credential-verifier.v1:'||${proof},'sha256'),'hex')`;
  await client.query(`
    create or replace function whimwren_private.test_issuer_credential_v1() returns trigger
    language plpgsql security definer set search_path='' as $$
    declare proof text; identity_id uuid;
    begin
      proof:=to_jsonb(new)->>case when tg_table_name='authorization_issuers_v12' then 'token_hash' else 'issuer_hash' end;
      select id into identity_id from whimwren_private.issuer_identities_v1 where kind=tg_argv[0] and legacy_key=proof;
      insert into whimwren_private.issuer_credentials_v1(issuer_id,generation,verifier,state,activated_at)
        values(identity_id,1,case when to_regprocedure('whimwren_private.credential_verifier_v2(text)') is null
            then 'cv1:'||encode(extensions.digest('clued.'||'credential-verifier.v1:'||proof,'sha256'),'hex')
            else 'cv2:'||encode(extensions.digest('whimwren.credential-verifier.v2:'||proof,'sha256'),'hex') end,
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
      select i.id,1,${verifier('i.legacy_key')},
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

// 20261231070000 ends the cv1 form and stops while an issuer in use is still cv1. A test whose credentials were seeded
// before cv2 existed calls this right before it applies that file: what production did when each one was next used.
export const CV1_STOP = '20261231070000_whimwren_cv1_stop_v1.sql';
export async function testCredentialsToCv2(client, bindingProofs = [], issuerProofs = []) {
  const swap = (proof) => `'cv2:'||encode(extensions.digest('whimwren.credential-verifier.v2:'||${proof},'sha256'),'hex')`;
  const old = (proof) => `'cv1:'||encode(extensions.digest('clued.credential-verifier.v1:'||${proof},'sha256'),'hex')`;
  await client.query('begin');
  try {
    await client.query('set local session_replication_role = replica');
    await client.query(`update whimwren_private.issuer_credentials_v1 c set verifier=${swap('i.legacy_key')}
      from whimwren_private.issuer_identities_v1 i where i.id=c.issuer_id and c.verifier=${old('i.legacy_key')}`);
    await client.query(`update whimwren_private.issuer_credentials_v1 c set verifier=${swap('p.proof')}
      from unnest($1::text[]) p(proof) where c.verifier=${old('p.proof')}`, [issuerProofs]);
    await client.query(`update public.whimwren_agent_bindings b set token_hash=${swap('p.proof')}
      from unnest($1::text[]) p(proof) where b.token_hash=${old('p.proof')}`, [bindingProofs]);
    await client.query('commit');
  } catch (error) { await client.query('rollback'); throw error; }
}
