import { stopCluster, removeTestDirectory, startCluster, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import { newCluster } from './pg-cluster-fixture.mjs';
import {allowRawTestBindings} from './raw-binding-grants-fixture.mjs';
import {setWorkerGatewayCaller,workerGatewayRpc,assertGatewayCloseoutBoundary} from './worker-gateway-caller-fixture.mjs';
import {testAccountCloud} from './resource-center-account-cloud-db.fixture.mjs';
import {membersOf,hostedVerify,leaseKeys,claimed,setup} from './train-executor-db-fixtures.mjs';
const JWT_AUTH_TIME=Math.floor(Date.now()/1000);

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const uuid=()=>crypto.randomUUID();
const hash=()=>crypto.randomBytes(32).toString('hex');

test('handed-over claim: exact head authorization requires the new private key, even on the same Binding',
  {timeout:300000},async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'clued-handover-execution-'));
  const server=newCluster({databaseDir:dir,user:'postgres',password:hash(),
    persistent:false,initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags:[...EPHEMERAL_POSTGRES_FLAGS],onLog(){},onError(message){process.stderr.write(message+'\n');}});
  const clients=[];
  try{
    await startCluster(server);
    const admin=server.getPgClient(); clients.push(admin); await admin.connect();
    await admin.query(`create role anon nologin; create role authenticated nologin;
      create role service_role nologin bypassrls; create role authenticator nologin noinherit;
      create schema auth; create schema extensions; create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
    for(const name of (await fs.readdir(path.join(root,'supabase/migrations'))).filter(n=>n.endsWith('.sql')).sort()){
      try{await admin.query(await fs.readFile(path.join(root,'supabase/migrations',name),'utf8'));}
      catch(error){throw new Error('Migration '+name+': '+error.message,{cause:error});}
    }
    await allowRawTestBindings(admin);
    await assertGatewayCloseoutBoundary(admin);
    const user=uuid(),token=hash();
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'handover-execution@example.invalid',now())",[user]);
    const binding=(await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','same Binding two sessions',$2,array['context:read','context:write'],array['*']) returning id`,[user,token])).rows[0].id;
    const gateway=server.getPgClient(); clients.push(gateway); await gateway.connect(); await setWorkerGatewayCaller(gateway);
    const call=(name,input)=>workerGatewayRpc(gateway,name,token,input);
    const made=await call('whimwren_record_mutate',{operation:'create',record_type:'task',record_schema_version:1,lifecycle_status:'active',
      scope:'global',idempotency_key:uuid(),authority:'observed',confidence_reason:'isolated execution fixture',source_refs:[],
      source_unavailable_reason:'fixture',mutation:{title:'exact head fixture',content:'fixture',type_fields:{execution_bucket:'next'}}});
    assert.equal(made.status,'committed');
    const started=await call('whimwren_work_claim_v1',{scope:'global',task_id:made.target_refs[0].id,idempotency_key:uuid(),
      holder_label:'execution fixture',holder_session_ref:'first-session',write_set:['fixture/**']});
    assert.equal(started.status,'committed');
    const oldKey=started.lease_key,claim=started.claim;
    const authorize=(key,extra={})=>call('whimwren_work_renew_v1',{action:'authorize_head',scope:'global',claim_id:claim.claim_id,
      fence:claim.fence,lease_version:claim.lease_version,progress_ref:'head:'+ 'a'.repeat(40),
      repository:'owner/repository',pr_number:7,head_sha:'a'.repeat(40),target_branch:'main',idempotency_key:uuid(),
      ...(key===undefined?{}:{lease_key:key}),...extra});
    const before=await authorize(oldKey); assert.equal(before.status,'committed');
    assert.equal((await admin.query('select count(*)::int n from whimwren_private.work_claim_head_authorizations_v1 where claim_id=$1 and revoked_at is null',[claim.claim_id])).rows[0].n,1);

    const native=server.getPgClient(); clients.push(native); await native.connect(); await native.query('set role authenticated');
    const jwt={sub:user,role:'authenticated',session_id:'owner-session',aal:'aal1',amr:[{method:'password',timestamp:JWT_AUTH_TIME}]};
    await native.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",[user,JSON.stringify(jwt)]);
    const preview=(await native.query('select public.whimwren_work_claim_handover_confirmation_issue_v1($1::jsonb) v',[{claim_id:claim.claim_id}])).rows[0].v;
    assert.equal(preview.status,'issued');
    const moved=(await native.query('select public.whimwren_work_claim_handover_v1($1::jsonb) v',[
      {confirmation_token:preview.confirmation_token,view_digest:preview.view_digest}])).rows[0].v;
    assert.equal(moved.status,'committed');
    const current={fence:moved.claim.fence,lease_version:moved.claim.lease_version};
    assert.equal((await authorize(undefined,{...current,holder_session_ref:'forged-new-session'})).error_code,'work_claim_lease_key_required');
    assert.equal((await authorize(oldKey,current)).error_code,'work_claim_lease_key_invalid');
    const fresh=await authorize(moved.lease_key,current); assert.equal(fresh.status,'committed'); assert.equal(fresh.execution_epoch,2);
    assert.equal((await admin.query('select count(*)::int n from whimwren_private.work_claim_head_authorizations_v1 where claim_id=$1 and revoked_at is null',[claim.claim_id])).rows[0].n,1);
    const receipts=(await admin.query("select metadata from public.whimwren_audit_receipts where user_id=$1 and operation='work_claim_authorize_head'",[user])).rows;
    const rows=(await admin.query('select to_jsonb(a) v from whimwren_private.work_claim_head_authorizations_v1 a where claim_id=$1',[claim.claim_id])).rows;
    for(const secret of [oldKey,moved.lease_key,crypto.createHash('sha256').update(moved.lease_key).digest('hex')]){
      assert.equal(JSON.stringify([receipts,rows,fresh]).includes(secret),false,'no private key or key hash in authorization data');
    }
    const replayId=uuid();
    const one=await authorize(moved.lease_key,{...current,idempotency_key:replayId});
    const two=await authorize(moved.lease_key,{...current,idempotency_key:replayId});
    assert.equal(one.authorization_id,two.authorization_id); assert.equal(two.replayed,true);
    const different=await authorize(moved.lease_key,{...current,idempotency_key:replayId,head_sha:'b'.repeat(40)});
    assert.equal(different.error_code,'work_claim_authorization_idempotency_conflict');
    // The CI transport gets no key. It consumes the exact server grant, and
    // read-only verify never claims to authorize an execution.
    const ciToken=hash();
    const ciBinding=(await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','dedicated CI',$2,array['context:read'],array['*']) returning id`,[user,ciToken])).rows[0].id;
    const grantReceipt=(await admin.query(`insert into public.whimwren_audit_receipts(user_id,context_key,operation,object_type,object_id,version,metadata,status)
      values($1,'global','fixture_role','binding',$2,1,'{}','committed') returning id`,[user,ciBinding])).rows[0].id;
    await admin.query(`insert into whimwren_private.binding_roles_v1(user_id,binding_id,role,granted_at,granted_receipt_id)
      values($1,$2,'ci-admission',clock_timestamp(),$3)`,[user,ciBinding,grantReceipt]);
    const ci=server.getPgClient();clients.push(ci);await ci.connect();await ci.query('set role anon');
    const verify=async(input)=>(await ci.query('select public.whimwren_work_verify_v1($1::text,$2::jsonb) v',
      [ciToken,{scope:'global',claim_id:claim.claim_id,...input}])).rows[0].v;
    await admin.query("update whimwren_private.work_claim_execution_policy_v1 set activated_at=clock_timestamp(),qualification_commit=$1",['f'.repeat(40)]);
    const read=await verify({});assert.equal(read.verdict,'ADMITTED');assert.equal(read.execution_authorized,false);
    const wanted={pr_ref:'owner/repository#7',head_sha:'a'.repeat(40),base_sha:'b'.repeat(40),target_branch:'main',changed_paths:['fixture/file']};
    // 现行 PR 绑定（20261108161615/20261122090000）：holder 的 authorize_head 只建 unknown 关系；
    // CI 的写 resolve_pr_claim 看到精确 head 授权后把关系激活为 active，verify 才按 active 关系准入。
    const resolve=async(pr,head)=>(await ci.query('select public.whimwren_work_verify_v1($1::text,$2::jsonb) v',
      [ciToken,{action:'resolve_pr_claim',scope:'global',pr_ref:pr,head_sha:head,base_sha:'b'.repeat(40),target_branch:'main'}])).rows[0].v;
    assert.equal((await resolve(wanted.pr_ref,wanted.head_sha)).binding_status,'bound');
    const admitted=await verify(wanted);assert.equal(admitted.verdict,'ADMITTED');assert.equal(admitted.execution_authorized,true);
    const observe=async(extra={})=>(await ci.query('select public.whimwren_work_verify_v1(null,$1::jsonb) v',
      [{action:'execution_current',repository:'owner/repository',head_sha:wanted.head_sha,pr_ref:wanted.pr_ref,target_branch:'main',...extra}])).rows[0].v;
    assert.deepEqual(await observe(),{status:'ok',guard_required:true,epoch_current:true,authorized_current:false});
    assert.equal((await observe({target_branch:'other'})).epoch_current,false);
    assert.deepEqual(await observe({repository:'unknown/repo',pr_ref:'unknown/repo#7'}),
      {status:'ok',guard_required:false,epoch_current:null,authorized_current:false});
    const storageGate=async(ref)=>(await admin.query(`select whimwren_private.work_claim_gate_v1($1,$2,'whimwren-storage',
      'storage_submit','collision_only','{}'::text[],$3::jsonb) v`,[user,binding,ref])).rows[0].v;
    assert.equal((await storageGate({claim_id:claim.claim_id,fence:current.fence})).error_code,'work_claim_lease_key_required');
    assert.equal((await storageGate({claim_id:claim.claim_id,fence:current.fence,lease_key:oldKey})).error_code,'work_claim_lease_key_invalid');
    assert.equal(await storageGate({claim_id:claim.claim_id,fence:current.fence,lease_key:moved.lease_key}),null);
    assert.equal((await storageGate({claim_id:uuid(),fence:1})).error_code,'work_claim_not_found');
    assert.equal((await verify({...wanted,head_sha:'b'.repeat(40)})).verdict,'REJECTED');
    assert.equal((await verify({...wanted,target_branch:'other'})).verdict,'REJECTED');
    assert.equal((await verify({...wanted,pr_ref:'another/repository#7'})).verdict,'REJECTED');
    assert.equal((await verify({...wanted,pr_ref:'owner/repository#8'})).verdict,'REJECTED');
    assert.equal((await verify({...wanted,changed_paths:['outside/file']})).verdict,'REJECTED');
    // Every historical head is captured, and an in-flight publication must
    // be settled before the trusted external revoker can acknowledge it.
    assert.equal((await authorize(moved.lease_key,{...current,head_sha:'b'.repeat(40),pr_ref:wanted.pr_ref})).status,'committed');
    assert.equal((await verify({...wanted,head_sha:'b'.repeat(40)})).verdict,'ADMITTED');
    const command=async input=>(await ci.query('select public.whimwren_work_verify_v1($1::text,$2::jsonb) v',
      [ciToken,{scope:'global',...input}])).rows[0].v;
    const ticket=await command({action:'publication_begin',claim_id:claim.claim_id,...wanted,run_id:'42',publication_key:uuid()});
    assert.equal(ticket.publication_required,true);assert.ok(ticket.publication_id);
    assert.ok(ticket.receipt_id);
    const againPreview=(await native.query('select public.whimwren_work_claim_handover_confirmation_issue_v1($1::jsonb) v',
      [{claim_id:claim.claim_id}])).rows[0].v;
    const handoverInput={confirmation_token:againPreview.confirmation_token,view_digest:againPreview.view_digest};
    // f6c8dcd7（PLAN-f6c8dcd7-A2 §3，方案 A）：网页交接当场出交接文字并签发钥匙，不再等撤销器排空旧准入。
    // 用例 1：第一次调用就 committed 且带钥匙；没有 pending 的 outbox 行；execution_epoch 只加 1（capture 的
    // new.execution_handover_pending:=true 承重：若它没把 pending 置真，这次交接会再触发一次 epoch+1，delivery 的 epoch 过期）。
    const completed=(await native.query('select public.whimwren_work_claim_handover_v1($1::jsonb) v',[handoverInput])).rows[0].v;
    assert.equal(completed.status,'committed');assert.match(completed.lease_key,/^whimwren_lk_[0-9a-f]{64}$/);
    assert.equal(completed.execution_epoch,3);assert.equal(completed.claim.fence,current.fence+1);
    assert.equal((await admin.query('select execution_epoch from whimwren_private.work_claims_v1 where claim_id=$1',[claim.claim_id])).rows[0].execution_epoch,'3',
      'the handover bumped the epoch exactly once');
    assert.equal((await admin.query("select count(*)::int n from whimwren_private.work_claim_revocation_outbox_v1 where claim_id=$1 and state<>'acknowledged'",[claim.claim_id])).rows[0].n,0,
      'no pending revocation outbox row is written by the epoch change');
    assert.equal((await admin.query('select execution_handover_pending p from whimwren_private.work_claims_v1 where claim_id=$1',[claim.claim_id])).rows[0].p,false);
    assert.equal((await observe()).epoch_current,false);
    assert.equal((await observe()).authorized_current,false,'the epoch change revoked the old authorizations; nothing authorized the new epoch yet');
    const batch=await command({action:'revocations_list'});
    assert.deepEqual(batch.revocations,[]);
    assert.equal(batch.publications[0].publication_id,ticket.publication_id);
    assert.deepEqual((await command({action:'revocations_contexts'})).context_keys,['global']);
    // Discovery comes from durable pending work, even without a live claim.
    await admin.query('update whimwren_private.work_claims_v1 set issued_at=least(issued_at,clock_timestamp()-interval \'2 seconds\'),expires_at=clock_timestamp()-interval \'1 second\' where claim_id=$1',[claim.claim_id]);
    assert.deepEqual((await command({action:'revocations_contexts'})).context_keys,['global']);
    assert.equal((await command({action:'revocations_list'})).publications[0].publication_id,ticket.publication_id);
    await admin.query('update whimwren_private.work_claims_v1 set expires_at=clock_timestamp()+interval \'1 hour\' where claim_id=$1',[claim.claim_id]);
    // More than 100 durable rows must not disappear behind a truncated page.
    const syntheticOutboxes=[];
    for(let n=0;n<105;n++){
      const id=uuid();syntheticOutboxes.push(id);
      await admin.query(`insert into whimwren_private.work_claim_revocation_outbox_v1
        (outbox_id,user_id,claim_id,context_key,execution_epoch,repository,head_sha)
        values($1,$2,$3,'global',3,'pagination/repo',$4)`,[id,user,claim.claim_id,n.toString(16).padStart(40,'0')]);
    }
    let cursor;const allOutboxes=[];
    do{
      const page=await command({action:'revocations_list',...(cursor?{outbox_cursor:cursor}:{})});
      assert.ok(page.revocations.length<=100);allOutboxes.push(...page.revocations.map(x=>x.outbox_id));cursor=page.next_outbox_cursor;
    }while(cursor);
    assert.equal(new Set(allOutboxes).size,batch.revocations.length+105);
    await admin.query('delete from whimwren_private.work_claim_revocation_outbox_v1 where outbox_id=any($1::uuid[])',[syntheticOutboxes]);
    const syntheticPublications=[];
    for(let n=0;n<105;n++){
      const id=uuid();syntheticPublications.push(id);
      await admin.query(`insert into whimwren_private.work_claim_publications_v1
        (publication_id,user_id,claim_id,execution_epoch,repository,head_sha,pr_ref,run_id,publication_key)
        values($1,$2,$3,2,'owner/repository',$4,'owner/repository#7','123',$5)`,[id,user,claim.claim_id,'a'.repeat(40),uuid()]);
    }
    cursor=undefined;const allPublications=[];
    do{
      const page=await command({action:'revocations_list',...(cursor?{publication_cursor:cursor}:{})});
      assert.ok(page.publications.length<=100);allPublications.push(...page.publications.map(x=>x.publication_id));cursor=page.next_publication_cursor;
    }while(cursor);
    assert.equal(new Set(allPublications).size,106);
    await admin.query('delete from whimwren_private.work_claim_publications_v1 where publication_id=any($1::uuid[])',[syntheticPublications]);
    assert.equal((await call('whimwren_work_verify_v1',{scope:'global',action:'revocations_list'})).error_code,'admission_binding_required');
    // 撤销队列的对象这次不删；用一条合成的当前 epoch 待办行锁住它原有的两条拒绝语义（旧 publication 未收尾、证据不全）。
    const legacyOutbox=(await admin.query(`insert into whimwren_private.work_claim_revocation_outbox_v1
      (user_id,claim_id,context_key,execution_epoch,repository,head_sha)
      values($1,$2,'global',3,'owner/repository',$3) returning outbox_id`,[user,claim.claim_id,'c'.repeat(40)])).rows[0].outbox_id;
    const acknowledgment={action:'revocation_ack',outbox_id:legacyOutbox,execution_epoch:3,
      evidence:{checks_revoked:true,auto_merge_disabled:true,dispatch_revoked:true}};
    assert.equal((await command(acknowledgment)).error_code,'work_claim_publications_unresolved');
    const deliveryId=(await admin.query('select delivery_id from whimwren_private.work_claim_handover_deliveries_v1 where user_id=$1 and claim_id=$2 order by created_at desc limit 1',
      [user,claim.claim_id])).rows[0].delivery_id;
    const collect=async()=> (await native.query('select public.whimwren_work_claim_handover_v1($1::jsonb) v',
      [{action:'collect',delivery_id:deliveryId}])).rows[0].v;
    assert.equal((await collect()).error_code,'work_claim_handover_text_already_delivered','the text was handed over on the spot');
    const ownerList=async()=>(await native.query('select public.whimwren_work_claims_owner_list_v1($1::jsonb) v',[{}])).rows[0].v;
    assert.equal((await ownerList()).claims.find(x=>x.claim_id===claim.claim_id).handover_pending_delivery_id,null);
    await native.query("select set_config('request.jwt.claims',$1,false)",[JSON.stringify({...jwt,session_id:'other-owner-session'})]);
    assert.equal((await ownerList()).claims.find(x=>x.claim_id===claim.claim_id).handover_pending_delivery_id,null);
    assert.equal((await collect()).error_code,'work_claim_handover_stale');
    await native.query("select set_config('request.jwt.claims',$1,false)",[JSON.stringify(jwt)]);
    // f6c8dcd7 必修 4（新 db 用例）：交接后旧 epoch（2 < 3）的 publication 走 publication_finish 不再写回 open——revoke 作业
    // 已删，没人再关它。按 publication_reconcile 的语义置 reconciled、先写回执再写 finished_receipt_id，回执带 retired_by: f6c8dcd7。
    const late=await command({action:'publication_finish',publication_id:ticket.publication_id,check_run_id:'99'});
    assert.equal(late.status,'committed');assert.equal(late.must_revoke,true,'a late green publisher must revoke its own check');
    assert.ok(late.receipt_id);
    const retiredPublication=(await admin.query(`select state,check_run_id,finished_receipt_id,
      (select jsonb_build_object('operation',r.operation,'metadata',r.metadata) from public.whimwren_audit_receipts r where r.id=finished_receipt_id) receipt
      from whimwren_private.work_claim_publications_v1 where publication_id=$1`,[ticket.publication_id])).rows[0];
    assert.equal(retiredPublication.state,'reconciled','an old-epoch publication is retired, never written back open');
    assert.equal(retiredPublication.check_run_id,'99');
    assert.equal(retiredPublication.finished_receipt_id,late.receipt_id,'the retirement receipt is recorded as finished_receipt_id');
    assert.equal(retiredPublication.receipt.operation,'work_claim_publication_retired');
    assert.equal(retiredPublication.receipt.metadata.retired_by,'f6c8dcd7');
    assert.equal(retiredPublication.receipt.metadata.retired_reason,'publication_finish_old_epoch');
    // 原有的拒绝/重放语义仍锁着：无 check_run_id 的 reconcile 仍被拒；补齐后是重放，回同一张回执。
    assert.equal((await command({action:'publication_reconcile',publication_id:ticket.publication_id,
      publisher_stopped:true,checks_revoked:true})).error_code,'work_claim_publication_unresolved');
    const reconciled=await command({action:'publication_reconcile',publication_id:ticket.publication_id,
      check_run_id:'99',publisher_stopped:true,checks_revoked:true});
    assert.equal(reconciled.status,'committed');assert.equal(reconciled.replayed,true);
    assert.equal(reconciled.receipt_id,late.receipt_id);
    // 撤销待办 ack 的“旧 epoch publication 未收尾”拒绝：用一条合成的旧 epoch open publication 锁住它。
    const blockingOpen=(await admin.query(`insert into whimwren_private.work_claim_publications_v1
      (user_id,claim_id,execution_epoch,repository,head_sha,pr_ref,run_id,publication_key)
      values($1,$2,2,'owner/repository',$3,'owner/repository#7','43',$4) returning publication_id`,
      [user,claim.claim_id,'b'.repeat(40),uuid()])).rows[0].publication_id;
    assert.equal((await command(acknowledgment)).error_code,'work_claim_publications_unresolved');
    await admin.query('delete from whimwren_private.work_claim_publications_v1 where publication_id=$1',[blockingOpen]);
    assert.equal((await command({...acknowledgment,evidence:{checks_revoked:true}})).error_code,'work_claim_revocation_incomplete');
    const legacyAck=await command(acknowledgment);
    assert.equal(legacyAck.status,'committed');assert.ok(legacyAck.receipt_id);
    assert.equal((await command(acknowledgment)).receipt_id,legacyAck.receipt_id);
    const replayAfterDelivery=(await native.query('select public.whimwren_work_claim_handover_v1($1::jsonb) v',[handoverInput])).rows[0].v;
    assert.equal(replayAfterDelivery.error_code,'work_claim_handover_text_already_delivered');
    assert.equal((await observe()).epoch_current,false,'previous CI admission never follows the new fence');
    assert.equal((await collect()).error_code,'work_claim_handover_text_already_delivered');
    assert.equal((await native.query('select public.whimwren_work_claim_handover_v1($1::jsonb) v',[handoverInput])).rows[0].v.error_code,
      'work_claim_handover_text_already_delivered');
    const oldAttempt=await call('whimwren_work_renew_v1',{scope:'global',claim_id:claim.claim_id,fence:completed.claim.fence,
      lease_version:completed.claim.lease_version,progress_ref:uuid(),lease_key:moved.lease_key});
    assert.equal(oldAttempt.error_code,'work_claim_lease_key_invalid');
    const ordinary=await call('whimwren_work_renew_v1',{scope:'global',claim_id:claim.claim_id,fence:completed.claim.fence,
      lease_version:completed.claim.lease_version,progress_ref:uuid(),lease_key:completed.lease_key});
    assert.equal(ordinary.status,'committed');
    assert.equal((await admin.query('select execution_epoch from whimwren_private.work_claims_v1 where claim_id=$1',[claim.claim_id])).rows[0].execution_epoch,'3');
    assert.equal((await authorize(completed.lease_key,{fence:ordinary.claim.fence,lease_version:ordinary.claim.lease_version,
      pr_ref:wanted.pr_ref})).status,'committed');
    // 用例 5（execution_current.authorized_current 的真值表）：新 epoch 已授权、当前 epoch 还没有准入 → 真；准入之后 → 假。
    const beforeAdmission=await observe();
    assert.equal(beforeAdmission.guard_required,true);assert.equal(beforeAdmission.epoch_current,false);
    assert.equal(beforeAdmission.authorized_current,true,'authorized in the new epoch and not admitted yet');
    assert.equal((await verify(wanted)).verdict,'ADMITTED');
    assert.equal((await observe()).epoch_current,true,'fresh private authorization and fresh CI admission qualify the new epoch');
    assert.equal((await observe()).authorized_current,false,'the current epoch already has its admission');
    // Pending always denies new execution, including same-Binding renewal.
    await admin.query('update whimwren_private.work_claims_v1 set execution_handover_pending=true where claim_id=$1',[claim.claim_id]);
    assert.equal((await verify(wanted)).reasons.includes('work_claim_handover_pending'),true);
    const pendingObservation=await observe();
    assert.equal(pendingObservation.epoch_current,false);
    assert.equal(pendingObservation.authorized_current,false,'a pending claim is never authorized_current');
    const pendingRenew=await call('whimwren_work_renew_v1',{scope:'global',claim_id:claim.claim_id,
      fence:ordinary.claim.fence,lease_version:ordinary.claim.lease_version,progress_ref:uuid(),lease_key:completed.lease_key});
    assert.equal(pendingRenew.error_code,'work_claim_handover_pending');
    const pendingRelease=await call('whimwren_work_release_v1',{scope:'global',claim_id:claim.claim_id,
      fence:ordinary.claim.fence,outcome:'completed',lease_key:completed.lease_key});
    assert.equal(pendingRelease.error_code,'work_claim_handover_pending');
    await assert.rejects(admin.query('update whimwren_private.work_claim_execution_policy_v1 set activated_at=null'),
      /work_claim_execution_cannot_restore_legacy_access/);
    assert.equal((await admin.query('select holder_binding_id from whimwren_private.work_claims_v1 where claim_id=$1',[claim.claim_id])).rows[0].holder_binding_id,binding);
    await assertGatewayCloseoutBoundary(admin);
  }finally{
    for(const client of clients)await client.end().catch(()=>{});
    await stopCluster(server); await removeTestDirectory(dir);
  }
});

test('no-page handover: private receiving proof, default On, Off enforced, no identity-by-session',
  {timeout:300000},async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'clued-free-handover-'));
  const server=newCluster({databaseDir:dir,user:'postgres',password:hash(),
    persistent:false,initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags:[...EPHEMERAL_POSTGRES_FLAGS],onLog(){},onError(message){process.stderr.write(message+'\n');}});
  const clients=[];
  try{
    await startCluster(server);
    const admin=server.getPgClient();clients.push(admin);await admin.connect();
    await admin.query(`create role anon nologin;create role authenticated nologin;
      create role service_role nologin bypassrls;create role authenticator nologin noinherit;
      create schema auth;create schema extensions;create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
    for(const name of (await fs.readdir(path.join(root,'supabase/migrations'))).filter(n=>n.endsWith('.sql')).sort())
      await admin.query(await fs.readFile(path.join(root,'supabase/migrations',name),'utf8'));
    await allowRawTestBindings(admin);
    const owner=uuid(),token=hash();
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'free-handover@example.invalid',now())",[owner]);
    const binding=(await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','shared Binding',$2,array['context:read','context:write'],array['*']) returning id`,[owner,token])).rows[0].id;
    const gw=server.getPgClient();clients.push(gw);await gw.connect();await setWorkerGatewayCaller(gw);
    const call=(name,input)=>workerGatewayRpc(gw,name,token,input);
    const create=async()=>{
      const task=await call('whimwren_record_mutate',{operation:'create',record_type:'task',record_schema_version:1,
        lifecycle_status:'active',scope:'global',idempotency_key:uuid(),authority:'observed',confidence_reason:'isolated handover',
        source_refs:[],source_unavailable_reason:'fixture',mutation:{title:'voluntary handover',content:'fixture',type_fields:{execution_bucket:'next'}}});
      return call('whimwren_work_claim_v1',{scope:'global',task_id:task.target_refs[0].id,idempotency_key:uuid(),
        holder_label:'sender',holder_session_ref:'sender',write_set:['fixture/**']});
    };
    const started=await create(),claim=started.claim;
    const renew=input=>call('whimwren_work_renew_v1',{scope:'global',claim_id:claim.claim_id,fence:claim.fence,
      lease_version:claim.lease_version,progress_ref:uuid(),...input});
    const native=server.getPgClient();clients.push(native);await native.connect();await native.query('set role authenticated');
    const jwt={sub:owner,role:'authenticated',session_id:'owner-setting',aal:'aal1',amr:[{method:'password',timestamp:JWT_AUTH_TIME}]};
    await native.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",[owner,JSON.stringify(jwt)]);
    const setting=(await native.query('select public.whimwren_work_free_handover_setting_v1($1::jsonb) v',[{}])).rows[0].v;
    assert.equal(setting.enabled,true);assert.equal(setting.version,0);assert.equal(setting.default,true);
    await assert.rejects(gw.query('select public.whimwren_work_free_handover_setting_set_v1($1::jsonb)',[{enabled:false,base_version:0}]),/permission denied/);
    assert.equal((await renew({action:'prepare_handover',idempotency_key:uuid(),holder_label:'receiver'})).error_code,'work_claim_handover_not_ready');
    await admin.query("update whimwren_private.work_claim_execution_policy_v1 set activated_at=clock_timestamp(),qualification_commit=$1",['f'.repeat(40)]);
    const restrictedToken=hash();
    await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','read only receiver',$2,array['context:read'],array['*'])`,[owner,restrictedToken]);
    await assert.rejects(workerGatewayRpc(gw,'whimwren_work_renew_v1',restrictedToken,
      {scope:'global',action:'prepare_handover',claim_id:claim.claim_id,fence:claim.fence,holder_label:'readonly',idempotency_key:uuid()}),
      /authorized|scope|permission|binding/);
    const expired=await renew({action:'prepare_handover',idempotency_key:uuid(),holder_label:'expired request'});
    await admin.query("update whimwren_private.work_claim_handover_requests_v1 set expires_at=clock_timestamp()-interval '1 second' where request_id=$1",
      [expired.request_id]);
    assert.equal((await renew({action:'offer_handover',request_id:expired.request_id,lease_key:started.lease_key})).error_code,
      'work_claim_handover_stale');
    const revokedToken=hash();
    const revokedBinding=(await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','revoked receiver',$2,array['context:read','context:write'],array['*']) returning id`,[owner,revokedToken])).rows[0].id;
    const revocable=await workerGatewayRpc(gw,'whimwren_work_renew_v1',revokedToken,
      {scope:'global',action:'prepare_handover',claim_id:claim.claim_id,fence:claim.fence,holder_label:'revocable',idempotency_key:uuid()});
    await admin.query('update public.whimwren_agent_bindings set revoked_at=clock_timestamp() where id=$1',[revokedBinding]);
    await assert.rejects(renew({action:'offer_handover',request_id:revocable.request_id,lease_key:started.lease_key}),
      /revoked|authorized|binding/);
    const prepareKey=uuid();
    const prepared=await renew({action:'prepare_handover',idempotency_key:prepareKey,holder_label:'receiver',holder_session_ref:'receiver'});
    assert.equal(prepared.status,'committed');assert.match(prepared.receiver_key,/^whimwren_lk_[0-9a-f]{64}$/);
    const replay=await renew({action:'prepare_handover',idempotency_key:prepareKey,holder_label:'receiver',holder_session_ref:'receiver'});
    assert.equal(replay.request_id,prepared.request_id);assert.equal(replay.receiver_key_unavailable,true);assert.equal('receiver_key' in replay,false);
    assert.equal((await renew({action:'accept_handover',request_id:prepared.request_id,receiver_key:prepared.receiver_key})).error_code,'work_claim_handover_not_offered');
    assert.equal((await renew({action:'offer_handover',request_id:prepared.request_id,holder_session_ref:'sender'})).error_code,'work_claim_lease_key_required');
    assert.equal((await renew({action:'offer_handover',request_id:prepared.request_id,lease_key:'clued_lk_'+hash()})).error_code,'work_claim_lease_key_invalid');
    assert.equal((await renew({action:'offer_handover',request_id:prepared.request_id,lease_key:started.lease_key})).status,'committed');
    assert.equal((await renew({action:'accept_handover',request_id:prepared.request_id,holder_session_ref:'receiver'})).error_code,'work_claim_handover_receiver_invalid');
    // f6c8dcd7（PLAN-f6c8dcd7-A2 §6 用例 2 的前置）：旧 epoch 里有一条已授权的 head。旧实现在 accept_handover 换 epoch 时
    // 会写撤销待办，deliver 见到未排空就返回 pending；方案 A 下不再写待办，当场签发钥匙。
    const authorizedBefore=await renew({action:'authorize_head',lease_key:started.lease_key,repository:'owner/repository',
      pr_number:9,head_sha:'a'.repeat(40),target_branch:'main',idempotency_key:uuid()});
    assert.equal(authorizedBefore.status,'committed',JSON.stringify(authorizedBefore));
    const accepted=await renew({action:'accept_handover',request_id:prepared.request_id,receiver_key:prepared.receiver_key});
    assert.equal(accepted.status,'committed');assert.match(accepted.lease_key,/^whimwren_lk_[0-9a-f]{64}$/);
    assert.equal(accepted.claim.claim_id,claim.claim_id);assert.equal(accepted.claim.fence,claim.fence+1);
    assert.equal(accepted.claim.holder_session_ref,'receiver');assert.equal(accepted.execution_epoch,2);
    // f6c8dcd7（§6 用例 2）：接收方的 transferred renew（accept_handover）当场拿到钥匙；epoch 只加 1，没有待办要等。
    assert.deepEqual((await admin.query('select execution_epoch::int e,execution_handover_pending p,lease_key_required k from whimwren_private.work_claims_v1 where claim_id=$1',[claim.claim_id])).rows[0],
      {e:2,p:false,k:true},'transferred renew delivers on the spot and bumps the epoch exactly once');
    assert.equal((await admin.query("select count(*)::int n from whimwren_private.work_claim_revocation_outbox_v1 where claim_id=$1 and state<>'acknowledged'",[claim.claim_id])).rows[0].n,0,
      'the epoch change writes no revocation outbox row');
    assert.equal((await renew({fence:accepted.claim.fence,lease_version:accepted.claim.lease_version,lease_key:started.lease_key})).error_code,'work_claim_lease_key_invalid');
    const publicView=(await admin.query('select whimwren_private.work_claim_view(w) v from whimwren_private.work_claims_v1 w where claim_id=$1',[claim.claim_id])).rows[0].v;
    const audit=(await admin.query('select metadata from public.whimwren_audit_receipts where user_id=$1',[owner])).rows;
    for(const secret of [started.lease_key,prepared.receiver_key,accepted.lease_key,
      crypto.createHash('sha256').update(prepared.receiver_key).digest('hex')])
      assert.equal(JSON.stringify([publicView,audit]).includes(secret),false,'no key or capability hash in public data');
    const off=(await native.query('select public.whimwren_work_free_handover_setting_set_v1($1::jsonb) v',[{enabled:false,base_version:0}])).rows[0].v;
    assert.equal(off.enabled,false);assert.equal(off.version,1);
    const blocked=await renew({action:'prepare_handover',idempotency_key:uuid(),holder_label:'another',fence:accepted.claim.fence});
    assert.equal(blocked.error_code,'work_claim_free_handover_disabled');
    const stale=(await native.query('select public.whimwren_work_free_handover_setting_set_v1($1::jsonb) v',[{enabled:true,base_version:0}])).rows[0].v;
    assert.equal(stale.error_code,'work_claim_handover_setting_version_conflict');
    // A previous receiving capability remains bound to that accepted operation;
    // repeating it answers the state only: the delivered key stays the one in use.
    const recovered=await renew({action:'accept_handover',request_id:prepared.request_id,receiver_key:prepared.receiver_key});
    assert.deepEqual([recovered.status,recovered.key_status,'lease_key' in recovered],['committed','not_repeated',false]);
    const on=(await native.query('select public.whimwren_work_free_handover_setting_set_v1($1::jsonb) v',
      [{enabled:true,base_version:1}])).rows[0].v;
    assert.equal(on.enabled,true);assert.equal(on.available,true);
    const receiverToken=hash();
    const receiverBinding=(await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','cross Binding receiver',$2,array['context:read','context:write'],array['*']) returning id`,[owner,receiverToken])).rows[0].id;
    const receiving=input=>workerGatewayRpc(gw,'whimwren_work_renew_v1',receiverToken,
      {scope:'global',claim_id:claim.claim_id,fence:recovered.claim.fence,...input});
    const cross=await receiving({action:'prepare_handover',idempotency_key:uuid(),holder_label:'cross receiver',holder_session_ref:'cross-session'});
    assert.equal(cross.status,'committed');
    const offered=await renew({action:'offer_handover',request_id:cross.request_id,fence:recovered.claim.fence,lease_key:accepted.lease_key});
    assert.equal(offered.status,'committed');
    assert.equal((await renew({action:'accept_handover',request_id:cross.request_id,fence:recovered.claim.fence,receiver_key:cross.receiver_key})).error_code,
      'work_claim_handover_receiver_invalid','even a private receiving capability is bound to its exact receiver Binding');
    assert.equal((await receiving({action:'accept_handover',request_id:cross.request_id,holder_session_ref:'cross-session'})).error_code,
      'work_claim_handover_receiver_invalid');
    const otherOwner=uuid(),otherToken=hash();
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'other-owner@example.invalid',now())",[otherOwner]);
    await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','other owner',$2,array['context:read','context:write'],array['*'])`,[otherOwner,otherToken]);
    assert.equal((await workerGatewayRpc(gw,'whimwren_work_renew_v1',otherToken,
      {action:'accept_handover',scope:'global',request_id:cross.request_id,receiver_key:cross.receiver_key})).error_code,
      'work_claim_handover_request_not_found');
    const fillers=[];
    for(let i=0;i<3;i++){
      const task=(await call('whimwren_record_mutate',{operation:'create',record_type:'task',record_schema_version:1,
        lifecycle_status:'active',scope:'global',idempotency_key:uuid(),authority:'observed',confidence_reason:'quota fixture',
        source_refs:[],source_unavailable_reason:'fixture',mutation:{title:'quota '+i,content:'fixture',type_fields:{execution_bucket:'next'}}})).target_refs[0].id;
      const filler=(await admin.query(`insert into whimwren_private.work_claims_v1(user_id,task_id,context_key,holder_binding_id,
        holder_session_ref,write_set,fence,issued_at,expires_at,hard_deadline_at,status,idempotency_key)
        values($1,$2,'global',$3,'cross-session',$4,1,clock_timestamp(),clock_timestamp()+interval '1 hour',
        clock_timestamp()+interval '1 day','ACTIVE',$5) returning claim_id`,[owner,task,receiverBinding,['quota/'+i],uuid()])).rows[0].claim_id;
      fillers.push(filler);
    }
    assert.equal((await receiving({action:'accept_handover',request_id:cross.request_id,receiver_key:cross.receiver_key})).error_code,
      'work_claim_budget_exhausted');
    await admin.query("update whimwren_private.work_claims_v1 set status='RELEASED',released_outcome='abandoned' where claim_id=any($1::uuid[])",[fillers]);
    const movedAcross=await receiving({action:'accept_handover',request_id:cross.request_id,receiver_key:cross.receiver_key});
    assert.equal(movedAcross.status,'committed');assert.equal(movedAcross.claim.fence,recovered.claim.fence+1);
    assert.equal(movedAcross.claim.task_id,claim.task_id);assert.equal(movedAcross.execution_epoch,3);
    assert.equal((await admin.query('select holder_binding_id from whimwren_private.work_claims_v1 where claim_id=$1',[claim.claim_id])).rows[0].holder_binding_id,
      receiverBinding);
    assert.notEqual((await renew({fence:movedAcross.claim.fence,lease_version:movedAcross.claim.lease_version,
      lease_key:accepted.lease_key})).status,'committed','old holder cannot act on the new private key generation');
    const contenders=[];
    for(const name of ['a','b']){
      const proof=hash();
      await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
        values($1,'synthetic',$2,$3,array['context:read','context:write'],array['*'])`,[owner,'concurrent '+name,proof]);
      const client=server.getPgClient();clients.push(client);await client.connect();await setWorkerGatewayCaller(client);
      const command=input=>workerGatewayRpc(client,'whimwren_work_renew_v1',proof,{scope:'global',...input});
      const request=await command({action:'prepare_handover',claim_id:claim.claim_id,fence:movedAcross.claim.fence,
        holder_label:'candidate '+name,holder_session_ref:'candidate-'+name,idempotency_key:uuid()});
      assert.equal(request.status,'committed');
      assert.equal((await receiving({action:'offer_handover',request_id:request.request_id,fence:movedAcross.claim.fence,
        lease_key:movedAcross.lease_key})).status,'committed');
      contenders.push({command,request});
    }
    const raced=await Promise.all(contenders.map(({command,request})=>command({action:'accept_handover',
      request_id:request.request_id,receiver_key:request.receiver_key})));
    assert.equal(raced.filter(x=>x.status==='committed').length,1);
    assert.equal(raced.filter(x=>x.error_code==='work_claim_handover_stale').length,1);
    assert.equal(raced.find(x=>x.status==='committed').claim.fence,movedAcross.claim.fence+1);
    assert.equal((await admin.query('select execution_epoch from whimwren_private.work_claims_v1 where claim_id=$1',[claim.claim_id])).rows[0].execution_epoch,'4');
    await assertGatewayCloseoutBoundary(admin);
    assert.notEqual(receiverBinding,binding);
  }finally{for(const c of clients)await c.end().catch(()=>{});await stopCluster(server);await removeTestDirectory(dir);}
});

test('async storage handover uses the actual cloud executor and original recovery journal',{timeout:300000},async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'clued-storage-handover-'));
  const server=newCluster({databaseDir:dir,user:'postgres',password:hash(),persistent:false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags:[...EPHEMERAL_POSTGRES_FLAGS],onLog(){},onError(message){process.stderr.write(message+'\n');}});
  let admin;
  try{
    await startCluster(server);admin=server.getPgClient();await admin.connect();
    await admin.query(`create role anon nologin;create role authenticated nologin;create role service_role nologin bypassrls;
      create role authenticator nologin noinherit;create schema auth;create schema extensions;create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
      create table auth.sessions(id uuid primary key,user_id uuid not null,not_after timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
    for(const name of (await fs.readdir(path.join(root,'supabase/migrations'))).filter(n=>n.endsWith('.sql')).sort())
      await admin.query(await fs.readFile(path.join(root,'supabase/migrations',name),'utf8'));
    await allowRawTestBindings(admin);
    const user=uuid(),project=uuid(),decision=uuid();
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'storage-handover@example.invalid',now())",[user]);
    await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,certainty_status,confirmed_at)
      values($1,$2,'Handover storage fixture','handover storage fixture',$3,'confirmed',now())`,[project,user,'project:'+project]);
    await admin.query(`insert into public.whimwren_memories(id,user_id,title,content,scope,project_id,record_type,status,
      record_schema_version,lifecycle_status,canonical_scope,type_fields,relations,source_refs,authority,confidence_reason)
      values($1,$2,'Owner test approval','isolated fixture','project',$3,'decision','active',1,'active',$4,
      '{"rationale":"fixture only"}','{}','{}','user_explicit','fixture')`,[decision,user,project,'project:'+project]);
    await testAccountCloud(t,admin,server,user,decision,{handoverOnly:true});
    await assertGatewayCloseoutBoundary(admin);
  }finally{await admin?.end().catch(()=>{});await stopCluster(server);await removeTestDirectory(dir);}
});

// cd0d752d：换 epoch 后旧 epoch 的撤销待办并入或被取代，不再永远 pending。
// f6c8dcd7（PLAN-f6c8dcd7-A2 §3、§6 第 4 条）：方案 A 之后 capture 不再写撤销待办；该迁移的存量退役由新迁移接手。
const SUPERSEDE_MIGRATION='20261215170000_work_claim_revocation_supersede_v1.sql';
const INSTANT_MIGRATION='20261216130000_work_claim_handover_instant_v1.sql';
// B5b：expand 改名（20261217000000）之后库对象都叫 whimwren_*。重放改名前的迁移时（迁移文件字节不改）把其中的库对象旧名换成新名；
// 角色名 whimwren_worker_gateway 不在改名范围内，保持原样。
const renamedSqlNames=sql=>sql.replace(/\bclued_(?!worker_gateway\b)/g,'whimwren_');
async function supersedeFixture({skipSupersedeMigration=false,skipInstantMigration=false}={}){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'clued-supersede-'));
  const server=newCluster({databaseDir:dir,user:'postgres',password:hash(),persistent:false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags:[...EPHEMERAL_POSTGRES_FLAGS],onLog(){},onError(message){process.stderr.write(message+'\n');}});
  const clients=[];
  await startCluster(server);
  const admin=server.getPgClient();clients.push(admin);await admin.connect();
  await admin.query(`create role anon nologin;create role authenticated nologin;
    create role service_role nologin bypassrls;create role authenticator nologin noinherit;
    create schema auth;create schema extensions;create extension pgcrypto with schema extensions;
    create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
    grant usage on schema auth,extensions to anon,authenticated,service_role;
    grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
  const names=(await fs.readdir(path.join(root,'supabase/migrations'))).filter(n=>n.endsWith('.sql')).sort();
  for(const name of names){
    if(skipSupersedeMigration&&name===SUPERSEDE_MIGRATION)continue;
    if(skipInstantMigration&&name===INSTANT_MIGRATION)continue;
    await admin.query(await fs.readFile(path.join(root,'supabase/migrations',name),'utf8'));
  }
  await allowRawTestBindings(admin);
  const user=uuid(),token=hash();
  await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'supersede@example.invalid',now())",[user]);
  await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
    values($1,'synthetic','holder',$2,array['context:read','context:write'],array['*'])`,[user,token]);
  const gateway=server.getPgClient();clients.push(gateway);await gateway.connect();await setWorkerGatewayCaller(gateway);
  const call=(name,input)=>workerGatewayRpc(gateway,name,token,input);
  const made=await call('whimwren_record_mutate',{operation:'create',record_type:'task',record_schema_version:1,lifecycle_status:'active',
    scope:'global',idempotency_key:uuid(),authority:'observed',confidence_reason:'supersede fixture',source_refs:[],
    source_unavailable_reason:'fixture',mutation:{title:'supersede',content:'fixture',type_fields:{execution_bucket:'next'}}});
  const started=await call('whimwren_work_claim_v1',{scope:'global',task_id:made.target_refs[0].id,idempotency_key:uuid(),
    holder_label:'holder',holder_session_ref:'s',write_set:['fixture/**']});
  assert.equal(started.status,'committed');
  const claimId=started.claim.claim_id;
  await admin.query("update whimwren_private.work_claim_execution_policy_v1 set activated_at=clock_timestamp(),qualification_commit=$1",['f'.repeat(40)]);
  // 两个 PR（同仓库）、三个已准入 head。
  for(const n of [1,2])await admin.query(`insert into whimwren_private.work_claim_pr_task_bindings_v1(user_id,repo_id,pr_number,task_id,status)
    values($1,'owner/repository',$2,$3,'active')`,[user,n,made.target_refs[0].id]);
  const heads=['a','b','c'].map(x=>x.repeat(40));
  await admin.query('update whimwren_private.work_claims_v1 set admitted_heads=$2 where claim_id=$1',[claimId,heads]);
  const bump=async()=>admin.query('update whimwren_private.work_claims_v1 set fence=fence+1 where claim_id=$1',[claimId]);
  const rows=async(where='true')=>(await admin.query(`select execution_epoch::int e,state,repository,head_sha,pr_ref,outbox_id,evidence
    from whimwren_private.work_claim_revocation_outbox_v1 where claim_id=$1 and ${where} order by execution_epoch,outbox_id`,[claimId])).rows;
  const epoch=async()=>Number((await admin.query('select execution_epoch from whimwren_private.work_claims_v1 where claim_id=$1',[claimId])).rows[0].execution_epoch);
  const finish=async()=>{for(const c of clients)await c.end().catch(()=>{});await stopCluster(server);await removeTestDirectory(dir);};
  return {admin,server,clients,user,claimId,heads,bump,rows,epoch,finish,names};
}

test('revocation supersede: epoch change folds old pending rows, no cross pairing, drain reaches terminal',
  async()=>{
  const f=await supersedeFixture();
  try{
    const {admin,server,user,claimId,bump,rows,epoch}=f;
    await bump();await bump();
    const current=await epoch();assert.equal(current,3);
    // f6c8dcd7（PLAN-f6c8dcd7-A2 §3，方案 A）：capture 不再写撤销待办，也不再调 supersede；换 epoch 只留下 pending 标记本身。
    assert.deepEqual(await rows(),[],'an epoch change no longer writes revocation outbox rows');
    assert.equal((await admin.query('select execution_handover_pending p from whimwren_private.work_claims_v1 where claim_id=$1',[claimId])).rows[0].p,true,
      'the epoch change still sets execution_handover_pending (a web handover relies on it to bump the epoch only once)');
    assert.equal((await admin.query("select count(*)::int n from public.whimwren_audit_receipts where operation='work_claim_revocation_superseded'")).rows[0].n,0);
    // 撤销队列这批对象本次不删：一条当前 epoch 的待办行照旧列得出、ack 得掉；drained 从一开始就是真。
    const ciToken=hash();
    const ciBinding=(await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','ci',$2,array['context:read'],array['*']) returning id`,[user,ciToken])).rows[0].id;
    const grant=(await admin.query(`insert into public.whimwren_audit_receipts(user_id,context_key,operation,object_type,object_id,version,metadata,status)
      values($1,'global','fixture_role','binding',$2,1,'{}','committed') returning id`,[user,ciBinding])).rows[0].id;
    await admin.query(`insert into whimwren_private.binding_roles_v1(user_id,binding_id,role,granted_at,granted_receipt_id)
      values($1,$2,'ci-admission',clock_timestamp(),$3)`,[user,ciBinding,grant]);
    const ci=server.getPgClient();f.clients.push(ci);await ci.connect();await ci.query('set role anon');
    const command=async input=>(await ci.query('select public.whimwren_work_verify_v1($1::text,$2::jsonb) v',[ciToken,{scope:'global',...input}])).rows[0].v;
    const drained=async()=>(await admin.query('select whimwren_private.work_claim_handover_drained_v1(c) v from whimwren_private.work_claims_v1 c where claim_id=$1',[claimId])).rows[0].v;
    const blocking=async()=>(await admin.query("select count(*)::int n from whimwren_private.work_claim_revocation_outbox_v1 where claim_id=$1 and state<>'acknowledged'",[claimId])).rows[0].n;
    assert.equal(await drained(),true,'nothing is left to drain after an epoch change');
    const synthetic=(await admin.query(`insert into whimwren_private.work_claim_revocation_outbox_v1
      (user_id,claim_id,context_key,execution_epoch,repository,pr_ref)
      values($1,$2,'global',3,'owner/repository','owner/repository#1') returning outbox_id`,[user,claimId])).rows[0].outbox_id;
    const listed=await command({action:'revocations_list'});
    assert.deepEqual(listed.revocations.map(x=>x.outbox_id),[synthetic],'only pending rows are listed');
    const ack=await command({action:'revocation_ack',outbox_id:synthetic,execution_epoch:3,
      evidence:{checks_revoked:true,auto_merge_disabled:true,dispatch_revoked:true}});
    assert.equal(ack.status,'committed',JSON.stringify(ack));
    assert.equal(await drained(),true);assert.equal(await blocking(),0);
  }finally{await f.finish();}
});

// f6c8dcd7（PLAN-f6c8dcd7-A2 §6 第 4 条 + 独审必修 2）：存量退役只动“旧 epoch（execution_epoch < 认领当前 epoch）、且认领没有
// 未完成 activation drain（work_claim_activation_drains_v1.completed_at is null）”的 pending 行：置 acknowledged，evidence 写
// retired_by: f6c8dcd7、retired_epoch；当前 epoch 的 pending 行与未完成 drain 的认领不碰；不删行，认领本身不动；迁移后换
// epoch 不再写行。
test('instant handover: the migration retires legacy pending outbox rows as acknowledged (retired_by f6c8dcd7)',
  async()=>{
  // 1) 未完成的 activation drain 挡住退役：drain 靠 outbox 排空才收尾，提前 ack 会被 work_claim_activation_ack_v1 误判为已排空。
  const blocked=await supersedeFixture({skipInstantMigration:true});
  try{
    const {admin,claimId,bump,rows,epoch,names}=blocked;
    await bump();await bump();await bump();
    // 关掉旧 capture 触发器再 bump：epoch 照常前移到 5，但不再写 epoch-5 的新待办（那 5 行留在 epoch 4，成为旧 epoch 存量）。
    await admin.query('alter table whimwren_private.work_claims_v1 disable trigger work_claim_zz_revocations_v1');
    await bump();
    await admin.query('alter table whimwren_private.work_claims_v1 enable trigger work_claim_zz_revocations_v1');
    assert.equal(await epoch(),5);
    const pendingIds=(await rows()).filter(r=>r.state==='pending').map(r=>r.outbox_id).sort();
    assert.equal(pendingIds.length,5,'legacy pending rows exist for the old epoch 4');
    assert.ok((await rows()).filter(r=>pendingIds.includes(r.outbox_id)).every(r=>r.e===4));
    assert.ok(names.includes(INSTANT_MIGRATION));
    const instantSql=renamedSqlNames(await fs.readFile(path.join(root,'supabase/migrations',INSTANT_MIGRATION),'utf8'));
    await admin.query('insert into whimwren_private.work_claim_activation_drains_v1(claim_id,execution_epoch) values($1,5)',[claimId]);
    await admin.query(instantSql);
    assert.deepEqual((await rows("state<>'acknowledged'")).map(r=>r.outbox_id).sort(),pendingIds,
      'an unfinished activation drain blocks the retirement of old-epoch pending rows');
  }finally{await blocked.finish();}
  // 2) 没有未完成 drain：旧 epoch 行退役，当前 epoch 的 pending 行保持 pending。
  const f=await supersedeFixture({skipInstantMigration:true});
  try{
    const {admin,user,claimId,bump,rows,epoch,names}=f;
    await bump();await bump();await bump();
    assert.equal(await epoch(),4);
    // 迁移前形态：旧 supersede（20261215170000）折叠更早 epoch 的待办，当前 epoch 4 剩 (2 PR + 3 head)=5 行 pending。
    const before=await rows();
    const pendingIds=before.filter(r=>r.state==='pending').map(r=>r.outbox_id).sort();
    assert.equal(pendingIds.length,5,'old supersede leaves only the current epoch (2 PR + 3 head) pending');
    assert.ok(before.filter(r=>r.state==='pending').every(r=>r.e===4));
    const settled=JSON.stringify(before.filter(r=>!pendingIds.includes(r.outbox_id)));
    // 关掉旧 capture 触发器再 bump：epoch 照常前移到 5，但不再写 epoch-5 的新待办（那 5 行留在 epoch 4，成为旧 epoch 存量）。
    await admin.query('alter table whimwren_private.work_claims_v1 disable trigger work_claim_zz_revocations_v1');
    await bump();
    await admin.query('alter table whimwren_private.work_claims_v1 enable trigger work_claim_zz_revocations_v1');
    assert.equal(await epoch(),5);
    // 一条当前 epoch（5）的 pending 行：仍是活的撤销义务，迁移不得动它。
    const currentRow=(await admin.query(`insert into whimwren_private.work_claim_revocation_outbox_v1
      (user_id,claim_id,context_key,execution_epoch,repository,head_sha)
      values($1,$2,'global',5,'owner/repository',$3) returning outbox_id`,[user,claimId,'d'.repeat(40)])).rows[0].outbox_id;
    const pendingBefore=(await admin.query('select execution_handover_pending p from whimwren_private.work_claims_v1 where claim_id=$1',[claimId])).rows[0].p;
    assert.ok(names.includes(INSTANT_MIGRATION));
    await admin.query(renamedSqlNames(await fs.readFile(path.join(root,'supabase/migrations',INSTANT_MIGRATION),'utf8')));
    const after=await rows();
    assert.equal(after.length,before.length+1,'no row deleted');
    assert.deepEqual(after.filter(r=>r.state!=='acknowledged').map(r=>r.outbox_id),[currentRow],
      'only the current-epoch pending row stays pending');
    const retired=after.filter(r=>pendingIds.includes(r.outbox_id));
    assert.equal(retired.length,5);
    assert.ok(retired.every(r=>r.state==='acknowledged'&&r.evidence.retired_by==='f6c8dcd7'&&r.evidence.retired_epoch===4),'every legacy pending row is retired');
    assert.equal(JSON.stringify(after.filter(r=>!pendingIds.includes(r.outbox_id)&&r.outbox_id!==currentRow)),settled,'older settled rows are left as they were');
    assert.equal((await admin.query('select execution_handover_pending p from whimwren_private.work_claims_v1 where claim_id=$1',[claimId])).rows[0].p,pendingBefore,'claim itself untouched');
    await bump();
    assert.deepEqual(await rows('execution_epoch=6'),[],'after the migration an epoch change writes nothing');
  }finally{await f.finish();}
});

// f6c8dcd7（独审 O1）：independent_reopen 的旧 epoch 分支——已 published 的独立 publication（independent_identity 非空）
// 在交接（fence 前移）使认领 execution_epoch 前移后，不写回 open，而是走 work_claim_publication_retire_v1 置 reconciled
// 并留下 finished_receipt_id 回执（operation work_claim_publication_retired、retired_by f6c8dcd7、retired_reason
// independent_reopen_old_epoch）。造数写法照本文件 publication_finish 旧 epoch 用例与存量退役用例的 supersedeFixture。
test('instant handover: independent_reopen retires an old-epoch published independent publication instead of reopening it',
  async()=>{
  const f=await supersedeFixture();
  try{
    const {admin,user,claimId,bump,epoch}=f;
    const oldEpoch=await epoch();
    assert.equal(oldEpoch,1);
    const sha256=text=>crypto.createHash('sha256').update(text,'utf8').digest('hex');
    const head='a'.repeat(40),base='b'.repeat(40),testSha='c'.repeat(40),manifest='d'.repeat(64);
    const json=v=>JSON.stringify(v);
    // 照 20261029050000 的 work_claim_independent_identity_valid_v1：job/3 数组文本 → job id → effect_key → publication_key。
    const jobText='["whimwren.independent-ci.job/3",'+[json('tdoljyj/cross-memory-system'),'7',json(head),json(base),json(testSha),
      json(manifest),json('gitleaks'),'1'].join(',')+']';
    const jobId=sha256(jobText);
    const effectKey=sha256('{"action":"native-independent-publication/1","app_id":5368905,"check_name":"gitleaks","job_id":'+json(jobId)+'}');
    const keyHash=sha256('{"action":"native-independent-publication-key/1","effect_key":'+json(effectKey)+'}').slice(0,32);
    const publicationKey=keyHash.slice(0,8)+'-'+keyHash.slice(8,12)+'-'+keyHash.slice(12,16)+'-'+keyHash.slice(16,20)+'-'+keyHash.slice(20,32);
    const identity={schema:'whimwren.independent-ci.publication-identity/1',provider:'independent-ci',
      job:{contract:'whimwren.independent-ci.job/3',id:jobId,repo:'tdoljyj/cross-memory-system',pr:7,headSha:head,baseSha:base,
        testSha,role:'gitleaks',sourceManifestSha256:manifest,createdAt:'2026-12-16T00:00:00Z',attempt:1},
      claim:{claim_id:claimId,fence:1,execution_epoch:oldEpoch},
      app_id:5368905,check_name:'gitleaks',controller_id:uuid(),effect_key:effectKey,publication_key:publicationKey};
    const publicationId=(await admin.query(`insert into whimwren_private.work_claim_publications_v1
      (user_id,claim_id,execution_epoch,repository,head_sha,pr_ref,run_id,publication_key,independent_identity,state)
      values($1,$2,$3,'tdoljyj/cross-memory-system',$4,'tdoljyj/cross-memory-system#7',null,$5,$6::jsonb,'published')
      returning publication_id`,[user,claimId,oldEpoch,head,publicationKey,json(identity)])).rows[0].publication_id;
    assert.equal((await admin.query('select state from whimwren_private.work_claim_publications_v1 where publication_id=$1',[publicationId])).rows[0].state,
      'published');
    // 交接等价动作：fence 前移触发 execution_epoch 前移，认领上的 after update 触发器 work_claim_independent_reopen_v1 随之开火。
    await bump();
    assert.equal(await epoch(),oldEpoch+1);
    const retired=(await admin.query(`select state,finished_receipt_id,
      (select jsonb_build_object('operation',r.operation,'metadata',r.metadata) from public.whimwren_audit_receipts r where r.id=finished_receipt_id) receipt
      from whimwren_private.work_claim_publications_v1 where publication_id=$1`,[publicationId])).rows[0];
    assert.equal(retired.state,'reconciled','an old-epoch published independent publication is retired, never written back open');
    assert.ok(retired.finished_receipt_id,'the retirement leaves a receipt on the publication');
    assert.equal(retired.receipt.operation,'work_claim_publication_retired');
    assert.equal(retired.receipt.metadata.retired_by,'f6c8dcd7');
    assert.equal(retired.receipt.metadata.retired_reason,'independent_reopen_old_epoch');
    assert.equal(retired.receipt.metadata.publication_id,publicationId);
    assert.equal(retired.receipt.metadata.retired_epoch,oldEpoch);
    assert.equal(retired.receipt.metadata.claim_execution_epoch,oldEpoch+1);
  }finally{await f.finish();}
});

// cd0d752d：终态认领不得带 execution_handover_pending（认领交接收尾前过期后，标记被永久冻住）。
const PENDING_TERMINAL_MIGRATION='20261215180000_work_claim_pending_terminal_v1.sql';
async function pendingTerminalFixture({skipMigration=false}={}){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'clued-pending-terminal-'));
  const server=newCluster({databaseDir:dir,user:'postgres',password:hash(),persistent:false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags:[...EPHEMERAL_POSTGRES_FLAGS],onLog(){},onError(message){process.stderr.write(message+'\n');}});
  const clients=[];
  const finish=async()=>{for(const c of clients)await c.end().catch(()=>{});await stopCluster(server);await removeTestDirectory(dir);};
  try{
    await startCluster(server);
    const admin=server.getPgClient();clients.push(admin);await admin.connect();
    await admin.query(`create role anon nologin;create role authenticated nologin;
      create role service_role nologin bypassrls;create role authenticator nologin noinherit;
      create schema auth;create schema extensions;create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
    for(const name of (await fs.readdir(path.join(root,'supabase/migrations'))).filter(n=>n.endsWith('.sql')).sort()){
      // f6c8dcd7：新迁移的 capture 也带终态清 pending，所以“修前形态”要同时跳过它，否则旧行为复现不出来。
      if(skipMigration&&(name===PENDING_TERMINAL_MIGRATION||name===INSTANT_MIGRATION))continue;
      await admin.query(await fs.readFile(path.join(root,'supabase/migrations',name),'utf8'));
    }
    await allowRawTestBindings(admin);
    const user=uuid(),token=hash();
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'pending-terminal@example.invalid',now())",[user]);
    await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','holder',$2,array['context:read','context:write'],array['*'])`,[user,token]);
    const gateway=server.getPgClient();clients.push(gateway);await gateway.connect();await setWorkerGatewayCaller(gateway);
    const call=(name,input)=>workerGatewayRpc(gateway,name,token,input);
    const newTask=async()=>{
      const made=await call('whimwren_record_mutate',{operation:'create',record_type:'task',record_schema_version:1,lifecycle_status:'active',
        scope:'global',idempotency_key:uuid(),authority:'observed',confidence_reason:'pending terminal fixture',source_refs:[],
        source_unavailable_reason:'fixture',mutation:{title:'pending terminal',content:'fixture',type_fields:{execution_bucket:'next'}}});
      assert.equal(made.status,'committed');return made.target_refs[0].id;};
    const claimTask=async taskId=>{
      const started=await call('whimwren_work_claim_v1',{scope:'global',task_id:taskId,idempotency_key:uuid(),
        holder_label:'holder',holder_session_ref:'s'+uuid(),write_set:['fixture/'+uuid()+'/**']});
      assert.equal(started.status,'committed',JSON.stringify(started));return started.claim.claim_id;};
    const state=async id=>(await admin.query('select status,execution_handover_pending p from whimwren_private.work_claims_v1 where claim_id=$1',[id])).rows[0];
    const setPending=id=>admin.query('update whimwren_private.work_claims_v1 set execution_handover_pending=true where claim_id=$1',[id]);
    // deadline_order: issued_at <= expires_at <= hard_deadline_at, so all three move into the past together.
    const pastExpiry=id=>admin.query(`update whimwren_private.work_claims_v1 set issued_at=clock_timestamp()-interval '3 minutes',
      expires_at=clock_timestamp()-interval '2 minutes',hard_deadline_at=clock_timestamp()-interval '1 minute' where claim_id=$1`,[id]);
    const expireDue=()=>admin.query('select whimwren_private.work_claim_expire_due($1)',[user]);
    return {admin,user,newTask,claimTask,state,setPending,pastExpiry,expireDue,finish};
  }catch(error){await finish();throw error;}
}

test('pending terminal: expiry clears execution_handover_pending',async()=>{
  const f=await pendingTerminalFixture();
  try{
    const id=await f.claimTask(await f.newTask());
    await f.setPending(id);
    assert.deepEqual(await f.state(id),{status:'ACTIVE',p:true},'live claim keeps the flag');
    await f.pastExpiry(id);await f.expireDue();
    assert.deepEqual(await f.state(id),{status:'EXPIRED',p:false});
  }finally{await f.finish();}
});

test('pending terminal: hard_deadline expiry clears execution_handover_pending',async()=>{
  const f=await pendingTerminalFixture();
  try{
    const id=await f.claimTask(await f.newTask());
    await f.setPending(id);
    // The hard deadline is the one that has passed and the lease ends with it (renewal never goes past it).
    await f.admin.query(`update whimwren_private.work_claims_v1 set issued_at=clock_timestamp()-interval '3 minutes',
      expires_at=clock_timestamp()-interval '1 minute',hard_deadline_at=clock_timestamp()-interval '1 minute' where claim_id=$1`,[id]);
    await f.expireDue();
    assert.deepEqual(await f.state(id),{status:'EXPIRED',p:false});
  }finally{await f.finish();}
});

test('pending terminal: backlog cleanup clears terminal claims only, ACTIVE pending is untouched',async()=>{
  const f=await pendingTerminalFixture({skipMigration:true});
  try{
    const stuck=await f.claimTask(await f.newTask()),live=await f.claimTask(await f.newTask());
    await f.setPending(stuck);await f.setPending(live);
    await f.pastExpiry(stuck);await f.expireDue();
    assert.deepEqual(await f.state(stuck),{status:'EXPIRED',p:true},'pre-fix shape: expired and still pending');
    await f.admin.query(renamedSqlNames(await fs.readFile(path.join(root,'supabase/migrations',PENDING_TERMINAL_MIGRATION),'utf8')));
    assert.deepEqual(await f.state(stuck),{status:'EXPIRED',p:false});
    assert.deepEqual(await f.state(live),{status:'ACTIVE',p:true});
  }finally{await f.finish();}
});

test('pending terminal: an expired pending claim does not block a new claim on the same task',async()=>{
  const f=await pendingTerminalFixture();
  try{
    const task=await f.newTask();
    const old=await f.claimTask(task);
    await f.setPending(old);await f.pastExpiry(old);
    const fresh=await f.claimTask(task);
    assert.notEqual(fresh,old);
    assert.equal((await f.state(old)).status,'EXPIRED');
    assert.deepEqual(await f.state(fresh),{status:'ACTIVE',p:false});
  }finally{await f.finish();}
});

// f6c8dcd7（PLAN-f6c8dcd7-A2 §6 第 3 条）：新 epoch 下同一 head 重新授权、重新准入后，入队行随认领的 fence/epoch 前移，
// head_claim 与 batch_members 都认它；旧 epoch 的入队行在 head_claim 这一步返回 null（合入安全由它保证）。
test('instant handover: the new-epoch queue row for the same head passes head_claim and batch_members, the old-epoch row returns null',
  async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'clued-train-epoch-'));
  const server=newCluster({databaseDir:dir,user:'postgres',password:hash(),persistent:false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags:[...EPHEMERAL_POSTGRES_FLAGS],onLog(){},onError(m){process.stderr.write(m+'\n');}});
  const clients=[];
  try{
    await startCluster(server);
    const admin=server.getPgClient();clients.push(admin);await admin.connect();
    await admin.query(`create role anon nologin;create role authenticated nologin;
      create role service_role nologin bypassrls;create role authenticator nologin noinherit;
      create schema auth;create schema extensions;create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
    for(const name of (await fs.readdir(path.join(root,'supabase/migrations'))).filter(n=>n.endsWith('.sql')).sort())
      await admin.query(await fs.readFile(path.join(root,'supabase/migrations',name),'utf8'));
    await allowRawTestBindings(admin);
    const user=uuid(),token=hash(),ciToken=hash(),project=uuid();
    const repository='owner/repository',head='a'.repeat(40),scope='project:'+project;
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'train-epoch@example.invalid',now())",[user]);
    await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,certainty_status,confirmed_at)
      values($1,$2,'Train epoch fixture','train epoch fixture',$3,'confirmed',now())`,[project,user,scope]);
    const holder=(await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','holder',$2,array['context:read','context:write'],array['*']) returning id`,[user,token])).rows[0].id;
    const ciBinding=(await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','CI',$2,array['context:read'],array['*']) returning id`,[user,ciToken])).rows[0].id;
    const grant=(await admin.query(`insert into public.whimwren_audit_receipts(user_id,context_key,operation,object_type,object_id,version,metadata,status)
      values($1,$2,'fixture_role','binding',$3,1,'{}','committed') returning id`,[user,scope,ciBinding])).rows[0].id;
    await admin.query(`insert into whimwren_private.binding_roles_v1(user_id,binding_id,role,granted_at,granted_receipt_id)
      values($1,$2,'ci-admission',clock_timestamp(),$3)`,[user,ciBinding,grant]);
    const gateway=server.getPgClient();clients.push(gateway);await gateway.connect();await setWorkerGatewayCaller(gateway);
    const call=(name,input)=>workerGatewayRpc(gateway,name,token,input);
    const made=await call('whimwren_record_mutate',{operation:'create',record_type:'task',record_schema_version:1,lifecycle_status:'active',
      scope,idempotency_key:uuid(),authority:'observed',confidence_reason:'isolated train epoch fixture',source_refs:[],
      source_unavailable_reason:'fixture',mutation:{title:'train epoch fixture',content:'fixture',type_fields:{execution_bucket:'next'}}});
    assert.equal(made.status,'committed',JSON.stringify(made));
    const started=await call('whimwren_work_claim_v1',{scope,task_id:made.target_refs[0].id,idempotency_key:uuid(),
      holder_label:'holder',holder_session_ref:'fixture',write_set:['fixture/**']});
    assert.equal(started.status,'committed',JSON.stringify(started));
    const claimId=started.claim.claim_id;
    const authorizeHead=(key,fence,version)=>call('whimwren_work_renew_v1',{action:'authorize_head',scope,claim_id:claimId,
      fence,lease_version:version,lease_key:key,repository,head_sha:head,target_branch:'main',pr_number:7,idempotency_key:uuid()});
    await admin.query("update whimwren_private.work_claim_execution_policy_v1 set activated_at=clock_timestamp(),qualification_commit=$1",['f'.repeat(40)]);
    await admin.query(`insert into whimwren_private.work_claim_pr_task_bindings_v1(user_id,repo_id,pr_number,task_id,status)
      values($1,$2,7,$3,'active')`,[user,repository,made.target_refs[0].id]);
    const ci=server.getPgClient();clients.push(ci);await ci.connect();await ci.query('set role anon');
    const verify=async(input)=>(await ci.query('select public.whimwren_work_verify_v1($1::text,$2::jsonb) v',
      [ciToken,{scope,claim_id:claimId,...input}])).rows[0].v;
    const admit=async()=>{
      const bound=(await ci.query('select public.whimwren_work_verify_v1($1::text,$2::jsonb) v',
        [ciToken,{action:'resolve_pr_claim',scope,pr_ref:repository+'#7',head_sha:head,base_sha:'b'.repeat(40),target_branch:'main'}])).rows[0].v;
      assert.equal(bound.binding_status,'bound',JSON.stringify(bound));
      return verify({pr_ref:repository+'#7',head_sha:head,base_sha:'b'.repeat(40),target_branch:'main',changed_paths:['fixture/file']});
    };
    assert.equal((await authorizeHead(started.lease_key,started.claim.fence,started.claim.lease_version)).status,'committed');
    assert.equal((await admit()).verdict,'ADMITTED');
    // 入队行与批次行按表约束直接写入，判定走同一批服务端函数：托管入队在旧 epoch 建的 merge_queue_join 行
    // 记着旧 claim_fence/execution_epoch（20261130150000:225-230），同 head 重入队时由 on conflict 前移（:231-236）。
    const nodeId=(await admin.query(`insert into whimwren_private.ci_nodes_v1(user_id,project_id,binding_id,name,profile,profile_sha256,
      identity_public_jwk,encryption_public_jwk,identity_fingerprint,encryption_fingerprint,registration_digest,idempotency_key)
      values($1,$2,$3,'hosted train node','{}'::jsonb,$4,'{"kty":"EC"}'::jsonb,'{"kty":"EC"}'::jsonb,$4,$4,$4,$5) returning node_id`,
      [user,project,holder,hash(),'node-'+uuid()])).rows[0].node_id;
    const receiptId=(await admin.query(`insert into public.whimwren_audit_receipts(user_id,context_key,operation,object_type,object_id,version,metadata,status)
      values($1,$2,'fixture_train_row','task',$3,1,'{}','committed') returning id`,[user,scope,made.target_refs[0].id])).rows[0].id;
    const workKey=crypto.createHash('sha256').update('train-epoch:'+claimId).digest('hex');
    const sourceManifest='1'.repeat(64);
    await admin.query(`insert into whimwren_private.ci_train_work_v2(work_key,user_id,project_id,repository_id,target_branch,action,pr,head_sha,
      claim_id,claim_fence,execution_epoch,source_manifest_sha256,policy_version,node_id,binding_id,binding_generation,key_version,
      expires_at,deadline_at,state,queue_settlement,receipt_id,queued_at)
      values($1,$2,$3,1,'main','merge_queue_join',7,$4,$5,$6,1,$7,'v1',$8,$9,1,1,clock_timestamp()+interval '1 hour',
      clock_timestamp()+interval '1 hour','completed',jsonb_build_object('disposition','join','admitted_by','hosted'),$10,clock_timestamp())`,
      [workKey,user,project,head,claimId,started.claim.fence,sourceManifest,nodeId,holder,receiptId]);
    const headClaim=async()=>(await admin.query(`select whimwren_private.ci_train_head_claim_v2(w,$1) v from whimwren_private.ci_train_work_v2 w where work_key=$2`,
      [repository,workKey])).rows[0].v;
    // 网页交接：epoch 1 → 2，当场拿到新钥匙；同一 head 在新 epoch 重新授权、重新准入。
    const native=server.getPgClient();clients.push(native);await native.connect();await native.query('set role authenticated');
    const jwt={sub:user,role:'authenticated',session_id:'train-epoch-owner',aal:'aal1',amr:[{method:'password',timestamp:JWT_AUTH_TIME}]};
    await native.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",[user,JSON.stringify(jwt)]);
    const preview=(await native.query('select public.whimwren_work_claim_handover_confirmation_issue_v1($1::jsonb) v',[{claim_id:claimId}])).rows[0].v;
    const moved=(await native.query('select public.whimwren_work_claim_handover_v1($1::jsonb) v',
      [{confirmation_token:preview.confirmation_token,view_digest:preview.view_digest}])).rows[0].v;
    assert.equal(moved.status,'committed',JSON.stringify(moved));assert.equal(moved.execution_epoch,2);
    assert.equal(await headClaim(),null,'the old-epoch queue row cannot claim the head once the epoch advanced');
    assert.equal((await authorizeHead(moved.lease_key,moved.claim.fence,moved.claim.lease_version)).status,'committed');
    assert.equal((await admit()).verdict,'ADMITTED');
    // bc46013d 修法 A：转绑升 execution_epoch 的同一事务已把入队行前移到新 fence/epoch（不再手工 update）。
    // 新代数 authorizeHead + admit 之后 head_claim 直接非空，work_key 与队列位置不变。
    const movedRow=(await admin.query('select work_key,claim_fence,execution_epoch,queued_at from whimwren_private.ci_train_work_v2 where work_key=$1',[workKey])).rows[0];
    assert.equal(Number(movedRow.execution_epoch),moved.execution_epoch,'the queue row was advanced to the new epoch in the rebind transaction');
    assert.equal(Number(movedRow.claim_fence),moved.claim.fence,'the queue row carries the new claim fence');
    assert.equal(movedRow.work_key,workKey,'the work_key is unchanged by the rebind migration');
    assert.ok(await headClaim(),'the new-epoch queue row claims the same head after re-authorization and admission');
    const batchId=crypto.createHash('sha256').update('batch:'+claimId).digest('hex');
    await admin.query(`insert into whimwren_private.ci_train_batches_v2(batch_id,user_id,project_id,repository_id,target_branch,base_sha,
      source_manifest_sha256,policy_version,members,state,node_id,binding_id,binding_generation,key_version,expires_at,receipt_id)
      values($1,$2,$3,1,'main',$4,$5,'v1',$6::jsonb,'forming',$7,$8,1,1,clock_timestamp()+interval '1 hour',$9)`,
      [batchId,user,project,'b'.repeat(40),sourceManifest,
        JSON.stringify([{pr:7,headSha:head,claimId,fence:moved.claim.fence,epoch:moved.execution_epoch}]),nodeId,holder,receiptId]);
    const members=(await admin.query('select whimwren_private.ci_train_batch_members_v2(b,$1,false) v from whimwren_private.ci_train_batches_v2 b where batch_id=$2',
      [repository,batchId])).rows[0].v;
    assert.ok(members,'batch_members accepts the re-authorized, re-admitted member of the new epoch');
    await assertGatewayCloseoutBoundary(admin);
  }finally{
    for(const client of clients)await client.end().catch(()=>{});
    await stopCluster(server);await removeTestDirectory(dir);
  }
});

// bc46013d r2（PLAN-bc46013d-rebind-epoch-20261220 §3，按审查 REVIEW-bc46013d-r1 第 3 条改写）：转绑升 execution_epoch 的同一事务里，
// 该认领托管入队的 merge_queue_join 待办行前移到新代数（generation+1，work_key 与队列位置不变）；在途批次成员不动
// （批号把成员 fence/epoch 算在内，节点端会重算比对），旧批照现有路径（PR_NOT_OPEN_OR_CHANGED 清理）作废；
// 新持有者重新 authorize_head + 准入之前新代数组不了批，之后下一次 batch_reserve 以新代数成批。
test('rebind: the hosted queue row advances in the rebind transaction, the in-flight batch keeps its members and is cleaned up, a new-epoch batch_reserve succeeds',
  async t=>{
  const {d}=await setup(t);
  const hx=await d.hostedExecutor();
  const item=await claimed(d,1791);
  const oldLeaseKey=leaseKeys.get(item.claim_id);
  const workRow=()=>d.one(d.admin,`select work_key,claim_fence,execution_epoch,generation,queued_at,queue_settlement
    from whimwren_private.ci_train_work_v2 where claim_id=$1 and action='merge_queue_join' and state='completed'`,[item.claim_id]);
  const before=await workRow();
  assert.equal(before.queue_settlement.admitted_by,'hosted',JSON.stringify(before));
  assert.deepEqual([Number(before.claim_fence),Number(before.execution_epoch)],[item.claim_fence,item.execution_epoch]);
  const old=await d.command(hx,'batch_reserve',{baseSha:d.sha('base'),members:membersOf(item)});
  assert.equal(old.state,'forming',JSON.stringify(old));
  const oldBatch=await d.one(d.admin,'select members from whimwren_private.ci_train_batches_v2 where batch_id=$1',[old.batchId]);
  // 网页交接：一次交接只升一次 epoch。
  const preview=await d.db.native('whimwren_work_claim_handover_confirmation_issue_v1',{claim_id:item.claim_id});
  assert.ok(preview.confirmation_token,JSON.stringify(preview));
  const moved=await d.db.native('whimwren_work_claim_handover_v1',
    {confirmation_token:preview.confirmation_token,view_digest:preview.view_digest});
  assert.equal(moved.status,'committed',JSON.stringify(moved));
  assert.equal(moved.execution_epoch,item.execution_epoch+1,'one handover advances the execution epoch exactly once');
  const fresh={...item,claim_fence:Number(moved.claim.fence),execution_epoch:moved.execution_epoch};
  // a) 待办行在转绑事务里前移：新 fence/epoch，generation+1（同托管入队 on-conflict），work_key 与队列位置不变。
  const row=await workRow();
  assert.equal(row.work_key,before.work_key,'the work_key is unchanged');
  assert.equal(Number(row.execution_epoch),fresh.execution_epoch,'the queue row advanced to the new epoch in the rebind transaction');
  assert.equal(Number(row.claim_fence),fresh.claim_fence,'the queue row carries the new claim fence');
  assert.equal(Number(row.generation),Number(before.generation)+1,'the generation bumps like the hosted on-conflict path');
  assert.equal(row.queued_at.toISOString(),before.queued_at.toISOString(),'the queue position is unchanged');
  // b) 在途批次成员原样不动，批号仍与重算值一致；成员 fence/epoch 与认领不符，组批核成员不过，
  //    已落地时收尾也只会走 claim_changed（ci_train_batch_adopt_v2 的同一比较），旧持有者认领不了。
  const kept=await d.one(d.admin,`select b.members,b.batch_id=whimwren_private.ci_train_batch_key_v2(b) key_matches,
      whimwren_private.ci_train_batch_members_v2(b,$2,false) member_expiry,
      (c.fence,c.execution_epoch) is distinct from ((b.members->0->>'fence')::bigint,(b.members->0->>'epoch')::bigint) claim_changed
    from whimwren_private.ci_train_batches_v2 b join whimwren_private.work_claims_v1 c on c.claim_id=$3
    where b.batch_id=$1`,[old.batchId,d.repository,item.claim_id]);
  assert.deepEqual(kept.members,oldBatch.members,'the in-flight batch members are unchanged');
  assert.deepEqual(kept.members,membersOf(item),'the in-flight batch still names the old fence/epoch');
  assert.equal(kept.key_matches,true,'the batch id still matches the recomputed batch key');
  assert.equal(kept.member_expiry,null,'the old-epoch member no longer passes the batch member check');
  assert.equal(kept.claim_changed,true,'adoption of the old batch would see a changed claim');
  // c) 旧持有者的钥匙不能再授权（围栏不削弱）。
  const renew=(key)=>workerGatewayRpc(d.db.gateway,'whimwren_work_renew_v1',d.db.token,{scope:d.scope,action:'authorize_head',
    claim_id:item.claim_id,fence:fresh.claim_fence,lease_version:moved.claim.lease_version,lease_key:key,repository:d.repository,
    head_sha:item.head_sha,target_branch:'main',pr_number:item.pr,idempotency_key:uuid()});
  assert.equal((await renew(oldLeaseKey)).error_code,'work_claim_lease_key_invalid');
  // d) 旧批照现有路径作废（节点读到成员失配时发的同一条清理）。
  const cleaned=await d.command(hx,'batch_cleanup',{batchId:old.batchId,generation:old.generation,reason:'PR_NOT_OPEN_OR_CHANGED',
    observedBaseSha:d.sha('base')});
  assert.equal(cleaned.state,'invalidated',JSON.stringify(cleaned));
  // e) 新代数授权与准入之前，新代数成员组不了批：不自动补发授权。
  const early=await d.command(hx,'batch_reserve',{baseSha:d.sha('base'),members:membersOf(fresh)});
  assert.deepEqual([early.status,early.error_code],['rejected','ci_work_lease_stale'],JSON.stringify(early));
  // f) 新持有者重新 authorize_head + 准入：待办行已在新代数，托管入队直接答 queued，不再升 generation；新批以新代数成批。
  const authorized=await renew(moved.lease_key);
  assert.equal(authorized.status,'committed',JSON.stringify(authorized));
  const admitted=await hostedVerify(d,fresh);
  assert.deepEqual([admitted.verdict,admitted.train_queue],['ADMITTED','queued'],JSON.stringify(admitted));
  const settled=await workRow();
  assert.equal(settled.work_key,before.work_key);
  assert.equal(Number(settled.generation),Number(before.generation)+1,'re-admission of the already advanced row does not bump again');
  const again=await d.command(hx,'batch_reserve',{baseSha:d.sha('base'),members:membersOf(fresh)});
  assert.equal(again.state,'forming',JSON.stringify(again));
  assert.notEqual(again.batchId,old.batchId,'the new batch has a new batch id computed from the new epoch');
  const fresher=await d.one(d.admin,`select members,batch_id=whimwren_private.ci_train_batch_key_v2(b) key_matches
    from whimwren_private.ci_train_batches_v2 b where batch_id=$1`,[again.batchId]);
  assert.deepEqual(fresher.members,membersOf(fresh));
  assert.equal(fresher.key_matches,true);
  // g) 一次换代一条回执：新旧值同为 jsonb 数字。
  const receipts=(await d.admin.query(`select binding_id,context_key,version,metadata from public.whimwren_audit_receipts
    where operation='work_claim_epoch_rebind_train_rows' and metadata->>'claim_id'=$1::text`,[item.claim_id])).rows;
  assert.equal(receipts.length,1,'one rebind receipt per epoch change');
  const [{metadata}]=receipts;
  assert.equal(Number(receipts[0].version),fresh.execution_epoch);
  assert.equal(receipts[0].context_key,d.scope);
  assert.equal(metadata.new_epoch,fresh.execution_epoch);
  assert.equal(metadata.new_fence,fresh.claim_fence);
  assert.deepEqual(metadata.moved_work,[{work_key:before.work_key,old_fence:item.claim_fence,old_epoch:item.execution_epoch,
    new_fence:fresh.claim_fence,new_epoch:fresh.execution_epoch,old_generation:Number(before.generation),
    new_generation:Number(before.generation)+1}]);
  assert.deepEqual(metadata.skipped,[]);
  assert.equal('moved_members' in metadata,false,'batch members are never rewritten');
});

// bc46013d 边界（规划 §3 第 4 条）：非 hosted 准入的已完成入队行，其 settled verify_head 效果行钉在旧代数、无 hosted 豁免
// （20261130150000:244-248），迁移不得改写已结清证据——保持原状并在回执 skipped 里说明；批次成员一律不动。
test('rebind: a non-hosted completed queue row keeps its settled old-epoch evidence and gets a receipt note, batch members untouched',
  async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'clued-rebind-native-'));
  const server=newCluster({databaseDir:dir,user:'postgres',password:hash(),persistent:false,
    initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags:[...EPHEMERAL_POSTGRES_FLAGS],onLog(){},onError(m){process.stderr.write(m+'\n');}});
  const clients=[];
  try{
    await startCluster(server);
    const admin=server.getPgClient();clients.push(admin);await admin.connect();
    await admin.query(`create role anon nologin;create role authenticated nologin;
      create role service_role nologin bypassrls;create role authenticator nologin noinherit;
      create schema auth;create schema extensions;create extension pgcrypto with schema extensions;
      create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
      grant usage on schema auth,extensions to anon,authenticated,service_role;
      grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
    for(const name of (await fs.readdir(path.join(root,'supabase/migrations'))).filter(n=>n.endsWith('.sql')).sort())
      await admin.query(await fs.readFile(path.join(root,'supabase/migrations',name),'utf8'));
    await allowRawTestBindings(admin);
    const user=uuid(),token=hash(),ciToken=hash(),project=uuid();
    const repository='owner/repository',head='a'.repeat(40),scope='project:'+project;
    await admin.query("insert into auth.users(id,email,email_confirmed_at) values($1,'rebind-native@example.invalid',now())",[user]);
    await admin.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key,certainty_status,confirmed_at)
      values($1,$2,'Rebind native fixture','rebind native fixture',$3,'confirmed',now())`,[project,user,scope]);
    const holder=(await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','holder',$2,array['context:read','context:write'],array['*']) returning id`,[user,token])).rows[0].id;
    const ciBinding=(await admin.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'synthetic','CI',$2,array['context:read'],array['*']) returning id`,[user,ciToken])).rows[0].id;
    const grant=(await admin.query(`insert into public.whimwren_audit_receipts(user_id,context_key,operation,object_type,object_id,version,metadata,status)
      values($1,$2,'fixture_role','binding',$3,1,'{}','committed') returning id`,[user,scope,ciBinding])).rows[0].id;
    await admin.query(`insert into whimwren_private.binding_roles_v1(user_id,binding_id,role,granted_at,granted_receipt_id)
      values($1,$2,'ci-admission',clock_timestamp(),$3)`,[user,ciBinding,grant]);
    const gateway=server.getPgClient();clients.push(gateway);await gateway.connect();await setWorkerGatewayCaller(gateway);
    const call=(name,input)=>workerGatewayRpc(gateway,name,token,input);
    const made=await call('whimwren_record_mutate',{operation:'create',record_type:'task',record_schema_version:1,lifecycle_status:'active',
      scope,idempotency_key:uuid(),authority:'observed',confidence_reason:'isolated rebind native fixture',source_refs:[],
      source_unavailable_reason:'fixture',mutation:{title:'rebind native fixture',content:'fixture',type_fields:{execution_bucket:'next'}}});
    assert.equal(made.status,'committed',JSON.stringify(made));
    const started=await call('whimwren_work_claim_v1',{scope,task_id:made.target_refs[0].id,idempotency_key:uuid(),
      holder_label:'holder',holder_session_ref:'fixture',write_set:['fixture/**']});
    assert.equal(started.status,'committed',JSON.stringify(started));
    const claimId=started.claim.claim_id;
    await admin.query("update whimwren_private.work_claim_execution_policy_v1 set activated_at=clock_timestamp(),qualification_commit=$1",['f'.repeat(40)]);
    const nodeId=(await admin.query(`insert into whimwren_private.ci_nodes_v1(user_id,project_id,binding_id,name,profile,profile_sha256,
      identity_public_jwk,encryption_public_jwk,identity_fingerprint,encryption_fingerprint,registration_digest,idempotency_key)
      values($1,$2,$3,'hosted train node','{}'::jsonb,$4,'{"kty":"EC"}'::jsonb,'{"kty":"EC"}'::jsonb,$4,$4,$4,$5) returning node_id`,
      [user,project,holder,hash(),'node-'+uuid()])).rows[0].node_id;
    const receiptId=(await admin.query(`insert into public.whimwren_audit_receipts(user_id,context_key,operation,object_type,object_id,version,metadata,status)
      values($1,$2,'fixture_train_row','task',$3,1,'{}','committed') returning id`,[user,scope,made.target_refs[0].id])).rows[0].id;
    const workKey=crypto.createHash('sha256').update('rebind-native:'+claimId).digest('hex');
    // 非 hosted 准入的已完成入队行：admitted_by 不是 'hosted'，迁移不得改写。
    await admin.query(`insert into whimwren_private.ci_train_work_v2(work_key,user_id,project_id,repository_id,target_branch,action,pr,head_sha,
      claim_id,claim_fence,execution_epoch,source_manifest_sha256,policy_version,node_id,binding_id,binding_generation,key_version,
      expires_at,deadline_at,state,queue_settlement,receipt_id,queued_at)
      values($1,$2,$3,1,'main','merge_queue_join',7,$4,$5,$6,1,$7,'v1',$8,$9,1,1,clock_timestamp()+interval '1 hour',
      clock_timestamp()+interval '1 hour','completed',jsonb_build_object('disposition','join','admitted_by','native'),$10,clock_timestamp())`,
      [workKey,user,project,head,claimId,started.claim.fence,'1'.repeat(64),nodeId,holder,receiptId]);
    const batchId=crypto.createHash('sha256').update('rebind-native-batch:'+claimId).digest('hex');
    await admin.query(`insert into whimwren_private.ci_train_batches_v2(batch_id,user_id,project_id,repository_id,target_branch,base_sha,
      source_manifest_sha256,policy_version,members,state,node_id,binding_id,binding_generation,key_version,expires_at,receipt_id)
      values($1,$2,$3,1,'main',$4,$5,'v1',$6::jsonb,'waiting_checks',$7,$8,1,1,clock_timestamp()+interval '1 hour',$9)`,
      [batchId,user,project,'b'.repeat(40),'1'.repeat(64),
        JSON.stringify([{pr:7,headSha:head,claimId,fence:started.claim.fence,epoch:1}]),nodeId,holder,receiptId]);
    // 网页交接升 epoch；非 hosted 成员与工作行保持原状。
    const native=server.getPgClient();clients.push(native);await native.connect();await native.query('set role authenticated');
    const jwt={sub:user,role:'authenticated',session_id:'rebind-native-owner',aal:'aal1',amr:[{method:'password',timestamp:JWT_AUTH_TIME}]};
    await native.query("select set_config('request.jwt.claim.sub',$1,false),set_config('request.jwt.claims',$2,false)",[user,JSON.stringify(jwt)]);
    const preview=(await native.query('select public.whimwren_work_claim_handover_confirmation_issue_v1($1::jsonb) v',[{claim_id:claimId}])).rows[0].v;
    const moved=(await native.query('select public.whimwren_work_claim_handover_v1($1::jsonb) v',
      [{confirmation_token:preview.confirmation_token,view_digest:preview.view_digest}])).rows[0].v;
    assert.equal(moved.status,'committed',JSON.stringify(moved));assert.equal(moved.execution_epoch,2);
    const row=(await admin.query('select claim_fence,execution_epoch from whimwren_private.ci_train_work_v2 where work_key=$1',[workKey])).rows[0];
    assert.equal(Number(row.execution_epoch),1,'the non-hosted completed row keeps its settled old epoch');
    assert.equal(Number(row.claim_fence),started.claim.fence,'the non-hosted completed row keeps its settled old fence');
    const member=(await admin.query(`select m from whimwren_private.ci_train_batches_v2 b,
      jsonb_array_elements(b.members) m where b.batch_id=$1`,[batchId])).rows[0].m;
    assert.equal(member.epoch,1,'the in-flight batch member keeps its old epoch');
    assert.equal(member.fence,Number(started.claim.fence),'the in-flight batch member keeps its old fence');
    // 不改写，但要留痕：回执说明为何跳过。
    const receipts=(await admin.query(`select metadata from public.whimwren_audit_receipts
      where operation='work_claim_epoch_rebind_train_rows' and metadata->>'claim_id'=$1::text`,[claimId])).rows;
    assert.equal(receipts.length,1,'one rebind receipt per epoch change');
    assert.deepEqual(receipts[0].metadata.moved_work,[],'nothing was moved');
    assert.deepEqual(receipts[0].metadata.skipped,[{work_key:workKey,old_fence:Number(started.claim.fence),old_epoch:1,
      admitted_by:'native',reason:'not_hosted_completed_row_settled_effects_pin_old_epoch'}],
      'the skipped non-hosted work row is explained in the receipt, with the same number types as the claim');
    assert.equal(receipts[0].metadata.new_epoch,moved.execution_epoch);
    assert.equal('moved_members' in receipts[0].metadata,false,'batch members are never rewritten');
    await assertGatewayCloseoutBoundary(admin);
  }finally{
    for(const client of clients)await client.end().catch(()=>{});
    await stopCluster(server);await removeTestDirectory(dir);
  }
});
