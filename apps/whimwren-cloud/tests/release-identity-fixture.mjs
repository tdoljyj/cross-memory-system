// The release door is the database login (migration 20261119130000_release_door_db_identity_v1). A test
// database applies every migration at once, so that migration's install meets no live release-door role and
// registers no release identity; the door then fails its probe. This does what the install did in
// production, without the retired release-door role (20261211120000_binding_role_release_door_retire_v1):
// one RELEASE_DOOR_DB_IDENTITY_INSTALLED receipt, the birth-revoked anchor Binding, one release_identity_v1
// row, and the given Binding revoked. The user is taken from the given Binding. Call it with the owner
// connection after the migrations (and after allowRawTestBindings).

export const RELEASE_REPOSITORY = 'tdoljyj/cross-memory-system';

export async function installReleaseIdentityFixture(admin, bindingId, repository = RELEASE_REPOSITORY) {
  const user = (await admin.query('select user_id from public.whimwren_agent_bindings where id=$1', [bindingId])).rows[0]?.user_id;
  if (!user) throw new Error(`release identity fixture: no binding ${bindingId}`);
  const receipt = (await admin.query(
    `insert into public.whimwren_audit_receipts(user_id,binding_id,context_key,operation,object_type,object_id,version,metadata)
     values($1,null,'global','release_door_install','release_identity',$2::text,1,
       jsonb_build_object('receipt_kind','RELEASE_DOOR_DB_IDENTITY_INSTALLED','principal','release_migration',
         'database_login',session_user::text,'repository',$2::text,
         'retired_bindings',to_jsonb(array[$3]::uuid[]),'retired_role_rows','[]'::jsonb))
     returning id`, [user, repository, bindingId])).rows[0].id;
  const anchor = (await admin.query(
    `insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys,revoked_at)
     values($1,'Whimwren','whimwren-release-workflow','cv1:'||encode(extensions.gen_random_bytes(32),'hex'),
       array['context:read'],array['global'],clock_timestamp())
     returning id`, [user])).rows[0].id;
  await admin.query(
    `insert into whimwren_private.release_identity_v1(user_id,repository,anchor_binding_id,installed_at,receipt_id)
     values($1,$2,$3,clock_timestamp(),$4)`, [user, repository, anchor, receipt]);
  await admin.query('update public.whimwren_agent_bindings set revoked_at=clock_timestamp() where id=$1 and revoked_at is null',
    [bindingId]);
  return { status: 'ok', installed: true, user_id: user, anchor_binding_id: anchor, receipt_id: receipt,
    retired_bindings: [bindingId], retired_role_rows: [] };
}

// The release workflow's call: the database login, no token.
export async function releaseDoor(admin, input) {
  return (await admin.query('select whimwren_private.release_door_v1($1) v', [input])).rows[0].v;
}
