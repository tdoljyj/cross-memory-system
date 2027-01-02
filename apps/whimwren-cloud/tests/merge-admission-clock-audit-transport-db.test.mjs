import { stopCluster, removeTestDirectory, EPHEMERAL_POSTGRES_FLAGS, EPHEMERAL_INITDB_FLAGS, startCluster } from './cluster-cleanup.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {build,stop} from 'esbuild';
import { newCluster } from './pg-cluster-fixture.mjs';
const here=path.dirname(fileURLToPath(import.meta.url)),cloud=path.resolve(here,'..');
const transportMigration='20261012030548_merge_admission_clock_audit_transport_v1.sql';
// The transport migration is replayed below as the sealed text it is, and it fingerprints function bodies the rename expand rewrites:
// the chain it is replayed on stops before the expand (names are the old ones there; the fixture maps the whimwren_ spelling).
const renameExpand='20261217000000_whimwren_db_rename_expand_v1.sql';
const {allowRawTestBindings}=await import(pathToFileURL(path.join(cloud,'tests/raw-binding-grants-fixture.mjs')));
const {workerGatewayRpc}=await import(pathToFileURL(path.join(cloud,'tests/worker-gateway-caller-fixture.mjs')));
const hash=value=>crypto.createHash('sha256').update(value).digest('hex'),uuid=()=>crypto.randomUUID();
const queue='merge:tdoljyj/cross-memory-system:main',counterexample=false;

test('typed C1 audit transport: actual database authorization and transaction boundaries',{timeout:300000},async t=>{
 const parent=await fs.realpath(process.env.WHIMWREN_TEST_TMP_ROOT??os.tmpdir()),directory=await fs.mkdtemp(path.join(parent,'whimwren-clock-audit-'));
 const workerDirectory=await fs.mkdtemp(path.join(parent,'whimwren-clock-audit-worker-'));
 const server=newCluster({databaseDir:directory,user:'postgres',password:crypto.randomBytes(32).toString('hex'),
   persistent:true,initdbFlags: [...EPHEMERAL_INITDB_FLAGS], postgresFlags:[...EPHEMERAL_POSTGRES_FLAGS],onLog(){},onError(){}}),clients=[];let db;
 try{
  await startCluster(server);db=server.getPgClient();clients.push(db);await db.connect();
  await db.query(`create role anon nologin;create role authenticated nologin;create role service_role nologin bypassrls;create role authenticator nologin noinherit;
   create schema auth;create schema extensions;create extension pgcrypto with schema extensions;
   create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,banned_until timestamptz,deleted_at timestamptz);
   create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
   create function auth.jwt() returns jsonb language sql stable as $$select coalesce(nullif(current_setting('request.jwt.claims',true),''),'{}')::jsonb$$;
   grant usage on schema auth,extensions to anon,authenticated,service_role;grant execute on function auth.uid(),auth.jwt() to anon,authenticated,service_role;`);
  const names=(await fs.readdir(path.join(cloud,'supabase/migrations'))).filter(x=>x.endsWith('.sql')&&x!==transportMigration&&x<renameExpand).sort(),chain=[];
  for(const name of names){const bytes=await fs.readFile(path.join(cloud,'supabase/migrations',name),'utf8');chain.push({name,sha256:hash(bytes)});
    try{await db.query(bytes);}catch(error){throw Error('Current transport prerequisite '+name+' failed',{cause:error});}}
  await allowRawTestBindings(db);
  const catalog=async()=> (await db.query(`select oid,proowner,proacl::text acl,proconfig,proargtypes::text args from pg_proc
    where oid='public.whimwren_mcp_audit_receipts(text,jsonb)'::regprocedure`)).rows[0];
  const beforeCatalog=await catalog();
  const rpc=async(r,input)=>{try{return await workerGatewayRpc(db,'whimwren_mcp_audit_receipts',r.token,input);}
    finally{const reset=async sql=>{try{await db.query(sql);}catch(error){if(error.code!=='25P02')throw error;}};
      await reset('reset role');await reset("select set_config('request.jwt.claims','{}',false)");}};
  const append=async(r,key,context='global',kind='admission_receipt',payload={})=>db.query(
    'select whimwren_private.merge_measurement_append_v1($1,$2,$3,$4,$5::jsonb)',[r.user,context,kind,key,JSON.stringify(payload)]);
  const make=async(contexts=['*'],scopes=['context:read','context:write','audit:read'])=>{const r={user:uuid(),token:crypto.randomBytes(32).toString('hex')};
    await db.query('insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())',[r.user,r.user+'@example.invalid']);
    r.binding=(await db.query(`insert into public.whimwren_agent_bindings(user_id,vendor,agent_name,token_hash,scopes,context_keys)
      values($1,'openai','private clock audit transport fixture',$2,$3,$4) returning id`,[r.user,r.token,scopes,contexts])).rows[0].id;
    await append(r,'bootstrap');return r;};
  const r=await make(),legacy=await rpc(r,{context_key:'global'}),legacyMeasurement=await rpc(r,{context_key:'global',measurement:{limit:1}});
  const candidate=await fs.readFile(path.join(cloud,'supabase/migrations',transportMigration),'utf8');await db.query(candidate);
  const workerSource=await fs.readFile(path.join(cloud,'worker/continuity.ts'),'utf8');
  // Bind this current transport regression to the independently reviewed Worker.
  // I9 changes only storage recovery routes/scheduler and scoped storage MCP
  // refusals. The replacement-reader refresh bridge also selects the actual
  // reader in those storage routes; C1 audit paths are unchanged. Its reviewed
  // predecessor was ba86106e5e68cf1ddc84cb04455d342a164650b5444e491abf59ad3f2902262f.
  // The prior OAuth guard binding was
  // 005e2c10ccff1369b356ca56ad905c2a063f270332860ad905751053e34dd6f4.
  // That and 23236e5f...24cf remain in earlier history; R9 registry and epoch
  // pins are separate and unchanged.
  // All C1 behavior/permission assertions below remain exact.
  // Prior storage reader refresh pin: 9aa56e4fa6e08eeda5011f86d3085163a7a11bc3ae691e1c9e408fb378f9fc43.
  // Prior storage-only Native absence pin: ffde428621829c2af21dba27c61f8494afe65ee6d9fcd50f86ebc08bca9e57f8.
  // Current storage registration wiring adds the authenticated program RPC
  // in the existing cron and Native recovery routes; C1 assertions stay exact.
  // Prior storage registration pin: ce0646006b8da6269ae233214c52dabc7a9d08a5e2c146895767c5288398f0d8.
  // PR #833, normally merged as 1f45e7ab, adds bounded Native read trace and
  // recovery diagnostics. Bind its exact inherited source; keep every C1
  // permission, transport and transaction assertion below unchanged.
  // Prior Native read diagnostic pin (f3f4493f4):
  // f2277f9683c3d632e60015a1ae3c05c66cfc4001dcd6ea41e97f69c783d45a76.
  // Reviewed successors through a438599e8 change only brand strings, storage
  // digest routes, the MTPE Owner Pin tool and two fixed /v1/ci/* doors; the
  // C1 audit tool, its RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before #1106 hosted-relay removal): 2578493c142cf0181db9206a877f34ec72f7289b8305fb7dd590de4a64a194f6.
  // #1106 only dropped the hosted scan-start import and door; C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
    // Prior pin (before the continuity-fold change): d09c61e3ced3d1c919477a0faef8493d310ee186b7801c712e90bbdac8345728.
  // That change only runs the resume/renew inbox-summary read beside the live-claims read (Task 8ba4ef85); C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // T3 changes scheduled dispatch and post-write projection wakeups; #1161 adds the exact /v1/github/events
  // dispatch before ordinary tracing. Other paths still go through the original CI and audit handling.
  // Database configuration now shares the same defaults with both Worker gateways. C1 audit transport is unchanged.
  // Prior pin (#1173 shared database configuration, before D1): d4bfa2ad260fddff58ae7a40d8684d59aa0264c72fa9b6c04a5001b0a264f3a2.
  // D1 dispatches the signed node renewal route before ordinary tracing, using the shared database transport.
  // Prior pin (D1 before merging #1173): ef2ce85811741d2220e000d84302549628b768ef1f2b9f3c4752dead1d18b5a3.
  // The renewal route's gateway fetch now passes redirect "manual" (workerd does not implement "error"; Task 942adbdb).
  // Prior pin (before that one-literal change): dbecf6920f7d592abe0751c8e11da1fcd2108368bd92412a1341b46a1b0ed0e3.
  // Record list paging (Task e712defa) adds RECORD_LIST_INPUT_REJECTIONS, mapping list refusals to tool errors.
  // Prior pin (before the paging refusals): 2087d718c3f9cc99e854a97e80f2e5e2dfd9b515b2e5065579c477b95c83b594.
  // The hosted CI identity door (Task 73ec65dd) adds one import and one fixed route line.
  // Prior pin (before that route): 292feb134629d97f441d7a6f337c18c79965a7803e998a3006c7726cca1dfaa7.
  // The script identity door (Task 7a226a65) adds one import, one fixed route line and the clued_script_identity_register tool.
  // Prior pin (before that door): a92171b0aed450fc5c491bee0b7fd8ff906913866852bf0707d290d34b0d70a1.
  // The Whimwren rename (B5a) only renames the Env CLUED_* fields to WHIMWREN_*; the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before the Whimwren env rename): 53cd99d019795e61de329078f62bfc8002171e3e631cd07158de307ae57268a0.
  // The Whimwren rename (B6 PR-1) publishes whimwren_* tool names and normalizes them to the internal clued_* names on entry; the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before the B6 public tool names): eded37d0b1a52e5059f8ed3907c30b1e4de96530ea66a5db659b57d0b2171715.
  // B6 PR-2 (served paths, dual offer) only routes the Agent contract and discovery paths through worker/served-paths.mjs and makes the bootstrap and MCP instructions report /whimwren-agent.md; the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before the B6 served paths): b13e47267391f50a2ff454f1dd7d9dc6395334afb4748e61fe5dd6624979a910.
  // B6 PR-3a only routes the Binding token prefix check through credential-prefix.ts (hasBindingTokenPrefix/isBindingToken); the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // B6 PR-3b only reports the issued Binding token prefix from credential-prefix.ts (ISSUED_BINDING_TOKEN_PREFIX) in the bootstrap contract; the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before B6 PR-3b): 0a60a44598d37d142addcf529f78bd9b9ec6b0a7ba5bc006fd554db8fea49f6d.
  // B8-R2 W only switches the worker's REST RPC calls from clued_* to the whimwren_* database names; the C1 audit tool, error mapping and REST route are unchanged.
  // Prior pin (before B8-R2 W): 1d99f09281b9ec15592d44f12a3ea785deb511bc40201c5251f81a7ac3009f1e.
  // The b6-app-brand change only rewrites BeamingFace user-facing strings to Whimwren; the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before b6-app-brand brand strings): 11ab751cb31f9e7fe1998295d4f573fee86f0bd72114c65ec8775e8943b714a8.
  // B8-G/H/I0 only adds count-only Workers Logs lines for legacy tool names, legacy served paths and legacy origins; the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before the B8-G0 count-only logs): 5db12147d93d0b01ab99c185d774d8f1359c2596d6f73970025c353a7bc7a785.
  // B8-G retires the public clued_* tool names (refused as unknown tools) and names the public whimwren_* tools in the
  // bootstrap lifecycle; the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before B8-G): 13fa696e88ef410efc29dd3a0863629997375f797b14cacde6857386f4986e6d.
  // Whimwren rename B8-H removes the legacy served paths and drops their count-only logs (countLegacyServedPath) from the
  // discovery and Agent contract branches; the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before B8-H): 8f99fc9356f8542add96442c6252d93d16f41ed48be0e20e1f0cdf4ec82047be.
  // Whimwren rename B8 cloud step 1 lets the resource-center authority, renewal and write request checks accept the
  // whimwren.* contract id next to clued.*; the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before B8 cloud step 1): 0bedbc4bbeb5b12f33a7b3af42d45af696cdb33b399f43ac5bf1e1dd8fd0b668.
  // Scope redesign step 1 (7d3fccaf) only lists the profile level, describes profile reads in the resume and search tools and
  // explains the refused profile checkpoint; the C1 audit tool, RPC mapping and REST route are unchanged.
  // Prior pin (before the profile reads): a9bd4fed116b15d3bdac5423f7e535450801ebf91d22c8321219652efedfa93b.
  // Whimwren rename B8 cloud step 2 only reports the onboard disclosure version under its whimwren.* name;
  // the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before B8 cloud step 2): d4b520237af160f206441c8ac17d7a899eb2af9a6d46e1082d480228988a2f8c.
  // Whimwren rename B8 cloud step 4 only names the resource-center authority / onboard contract ids in their whimwren.*
  // form (the reply to the node kernel keeps the old id's bytes); the C1 audit tool, RPC mapping and REST route are unchanged.
  // Prior pin (before B8 cloud step 4): 0c6cef71418601962c2a52b9ef07b312063bc3d20bca3d76aed6dc14d7151a3c.
  // Whimwren rename B8-U only renames the old brand in public error messages, the 401 realm, tool descriptions and
  // server instructions; the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before B8-U): ee4206fdd8e03f671445ab0e9b2a21367d8366e502721fafe08463a8378701e9.
  // Search recall (f8e2fc28) only describes and passes the search view (summary by default for Agents) and its refusal;
  // the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before the search view): 89f85a9d988408daac31674cc1d6ff2ea9e91a67d31da1f0ce5267cf32af3ce5.
  // Owner-requested Project creation (0b47b996) only rewords two bootstrap project-creation values; the C1 audit tool, RPC
  // mapping, error mapping and REST route are unchanged (pin 66e9b942fd8809319b029b93fa8b2a5fa7eb7b572dd74c87bb1ec23755da6a4c).
  // B8-M then only switches the worker's remaining REST RPC calls (whimwren_mcp_*, whimwren_user_*, whimwren_oauth_call, record/intake,
  // model candidates) and the agent bindings table read to the whimwren_* database names; the C1 audit tool, error mapping and
  // REST route are unchanged.
  // Prior pin (before both): fb09c43d48387865230f8f690401db426bf52bebfbaf0dcaedb1acd758f9acb0.
  // Project creation (0b47b996) then only turns a create's user_confirmed "true" string into the boolean before the project RPC;
  // the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before that): bc58aad9b4dc26904ce6d2915a0ee9564846cf47789ec6a220816a14a11c35e4.
  // The online project board (8e58eb40) only adds one import and one fixed route line for the signed board door, dispatched before
  // ordinary tracing; the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before the board door): 812216a034d645c9a31c2a33e19b63a806518d878683d617a2508b7d6232df9c.
  // The rules brief (Task 00bc04ad) only imports and registers the rules brief tool and answers it from its own branch of
  // callTool; the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before the rules brief): 821ebc7cf3bd3e09042ed585fa59583c1abb7edbced9273901a21c314e9956a1.
  // The B8 internal tool-name rename (489152fa) only renames the canonical clued_X tool keys to the published whimwren_X names;
  // the database p_tool of whimwren_oauth_call and the pinned permission/sanitization helpers still get the old spelling
  // through legacyToolName, so the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (rules brief, before that rename): b0b0277d70748b654abc8c1d423cf798ccb36a951361a205ffafdc05921a1139.
  // The B8 build-constant rename only reads __WHIMWREN_BUILD_SHA__ before the old define, accepts whimwren_ rc token prefixes beside
  // clued_ ones and emits whimwren_components beside clued_components; the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before the build-constant rename): f322df72269450b606624ea04719804065a3e40232cc6c773a327225edc0d72c.
  // Owner-requested project operations (96b52978) only add two lines to the project_lifecycle description; the C1 audit
  // tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before them): e85c075514489e021c886bba4e9a17eae8ec2fe9c27beac324ef9ed102c7ecd9.
  // Retiring the old Binding token prefix (489152fa B8-J) only refuses a whimwren_bnd_ bearer like a missing credential;
  // the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before the old prefix was retired): b9e4bd921d03847ca18db573f68465f745a1e3033c10e2d0bc99feb86f36ee51.
  // record_mutate field checks for every operation (Task f0be28e2) change only validateRecordMutationInput and its
  // error projection; C1 audit tool, RPC mapping, audit error mapping and REST route are unchanged.
  // Prior pin (before those checks): 9826c4aff0d799e89456b06d505a43f244ead07a8c6d03a0a1d44df8334b1d08.
  // The last rename step (9ceb2e55) only changes names: _meta keys, the service and basis strings, and the whimwren_X tool
  // name now passed to permission guidance and sanitization. C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Its second part also passes the whimwren_X name as the p_tool of whimwren_oauth_call, which takes both spellings.
  // Prior pin (before it): b7dc23cb75c1ff5e9260be59574406a6a990a8835b61f0051328d198edd13bda.
  // Task ec97b244 only imports withWorkClaimGuidance and wraps the work-claim answer with it in callTool;
  // the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before the claim guidance): 57b3430c7e4337deb8e4b951614aa76bb87ed270813b839979b9fc751fa3eec6.
  // Similar-task hints (Task b5b413e1) only add the receipt hint wiring in callTool and the REST record route;
  // C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before similar-task hints): 4b08eb29e0fdabb056f43e18d5fb945c41dcdf144d56baf0dbeae79497349479.
  // New decisions (Task eb115050) only put the resume's new_decisions list first in callTool; the C1 audit tool,
  // RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before new decisions): edc4aa00f4225cb88476e5c306788a113d1f6526905c734b4e42d38edc304746.
  // The task board (Task 503ec706) only registers the whimwren_board_read tool; the C1 audit tool, RPC mapping, error
  // mapping and REST route are unchanged.
  // Prior pin (before the task board): 5262246b22d61807eb7918949486fe7c7c5d175793ad8d02b3c3a081e86c7e51.
  // Work next (Task 503ec706) only registers the whimwren_work_next tool, its argument check and its structured refusals;
  // the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (after the rename's end, which only dropped the resume's clued_components copy and the __CLUED_BUILD_SHA__
  // fallback): bd24a93238be5ebc3f3d3b2d3d84926c42b6de73c572d7c50c9ff438c49716b1.
  // The rename finish renames the P5 RPC names the Worker calls (clued_p5_* to whimwren_p5_*) and stops reading the expired clued_rcb_/rcr_/rcw_/srp_ token prefixes; the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before the rename finish): a11bec0ebf747cb2ce20f2bb4adc15b26a22eb6fb0988f52f17093e1f78b9b6d.
  // Project hooks (Task 503ec706) only carry project_hooks into the resume result; the C1 audit tool, RPC mapping, error
  // mapping and REST route are unchanged.
  // Prior pin (before project hooks): f68d93f0ab967a96c803777dac80d86a83f58f3b895c5deffa01f6449e2c265e.
  // Task 06f340c3 sends session resume once more after a statement timeout; the C1 audit tool, RPC mapping, error
  // mapping and REST route are unchanged.
  // Prior pin (before the resume retry): 4e6cd3b0b796c04e6f4102618c531294292e4aeb59099b0fc602032191eec998.
  // Removing the legacy clued_ usage counter only drops its import and calls from continuity.ts.
  // Prior pin (before the counter was removed): 924e2876fa931536cf0132d85ef9c49113126e7b68e92a4c50a77659e76fbbaa.
  // Independent review gate batch 1 (22c5a0ff) registers the work review tools; the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before the review tools): 07cc1f1d07564f076a088d6c267f3a2fbe1b0f032d68e5c6b2efa22f45865176.
  // M2 qualification issuance only registers the model-domain M2 issue tool, its feature gating and its error projection in
  // continuity.ts; the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before the M2 issue tool): 8a7d1b868401a03c3f79bcd7983b2be9edaa59d6db8d967d9b1976c27a75545a.
  // Client advisories batch 1 (85bd3d6d + 210ac820) adds client_report/advisory_ack to resume and mcp_tools to bootstrap;
  // the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before client advisories): 6e27cb862bbceeab6751e823c522373c699e9e0641ce1c1399b2a1b8af48897a.
  // Red PR report 1a (PR #2244) folds the red-PR reminders into the answer flow and registers their oauth tool arm in continuity.ts; the C1 audit tool, RPC mapping, error mapping and REST route are unchanged.
  // Prior pin (before the red PR report): e21611b71ddf863be4f1fbcfc1167cb1668110fbd711006a79feb15952c8ccf1.
  // Task 503ec706 hooks review only passes project_hooks_scope through the resume result; the C1 audit tool, RPC mapping, error
  // mapping and REST route are unchanged.
  // Prior pin (before the hooks review): f7ea6b9eb94c8d1a621afa44e5d422a85fa64ab5210a3d120e1c01cce3fc738f.
  assert.equal(hash(workerSource),'58cf542b33973e127ce1e09762f297174affcaf95b06f9a61844e8525fb79870');
  // The historical 8afae4cb pin predates the comment-only Global -> personal records (global) clarification.
  // B6 PR-1 only changes the tool names shown in permission guidance to their public whimwren_* form.
  // Prior pin (before the B6 public tool names): 7615083917d9cd19460caa1ca23fd531eec804a6a15acea4a821a6eabb03c40c.
  // Scope redesign step 1 (7d3fccaf) only names the profile context when a level=profile record list is refused.
  // Prior pin (before the profile reads): 89c589f73779b3b61fafedb0a1adcf2a7ff84f9c5725fc6646e9595f6c3b4853.
  // Owner-requested Project creation (0b47b996) only adds the refusal text of the project tool.
  // Prior pin (before owner-requested creation): 2455766bede6ef7ad7d498a3feaa188179667c1d689ba2f95b21959c5a4613a9.
  // Owner-requested project operations (96b52978) only change the refusal text of the project tool.
  // Prior pin (before them): d351434cd482f8dafb720ec54a176d816efd4dce01d9e29d806f545869282d7b.
  // The same step (9ceb2e55) makes both modules compare the whimwren_X tool names their callers now pass; no text changes.
  // Prior pins (before it): fc449ec366fff8e0124bfb496cb6eabfbab750c884fbd6fbdf1c687572e2faef and
  // 75760e14d35778bf077985b9a3300155a47080198516b7117035214ad8883bb2.
  // The task board tool (Task 503ec706) names its project in project_id alone; the refusal text is unchanged.
  // Prior pin (before it): a600f92adb8d43383eebc160cf50a8ba20c7cd8d53a7dbd255b811674265c3c2.
  // Work next names its project in project_id alone, like the board tool; the refusal text is unchanged.
  // Prior pin (before it): 99bdbbe69fcb9efdfe716f5213fb784bc9bd216b9349ecf6c2a67721af2f4fe3.
  // Independent review gate batch 1 (22c5a0ff) names the work review tools in permission guidance; the refusal text is unchanged.
  // Prior pin (before the review tools): bb8ba8f05b43e041741e9e5585fbd35b7c05c0a0faf7016e9b722747f575cf8e.
  // The board write tool (priority merge segment 2) names its project in project_id alone; the refusal text is unchanged.
  // Prior pin (before it): a3db44f009fb4791443781779b648da6547f4af2756987c1cb93edcee2ed432e.
  assert.equal(hash(await fs.readFile(path.join(cloud,'worker/permission-guidance.ts'),'utf8')),'609df44c334462831d94504ff28d92f845b09b8c0f3cb5852c976c2ab516ab5b');
  assert.equal(hash(await fs.readFile(path.join(cloud,'worker/result-sanitization.ts'),'utf8')),'8f694cdcb363fcf11ed7fa5bdd1d749976602c7329099992290d0ab7a628c4b8');
  const workerContents=workerSource;
  const workerOutput=path.join(workerDirectory,'continuity.mjs');
  await build({stdin:{contents:workerContents,sourcefile:path.join(cloud,'worker/continuity.ts'),resolveDir:path.join(cloud,'worker'),loader:'ts'},
    outfile:workerOutput,bundle:true,platform:'node',format:'esm',logLevel:'silent'});stop();
  const {handleContinuityRequest:handle}=await import(pathToFileURL(workerOutput));
  const open=(actor,extra={})=>rpc(actor,{context_key:'global',measurement:{operation:'clock_open',queue_ref:queue,...extra}});
  const seal=(actor,e,extra={})=>rpc(actor,{context_key:'global',measurement:{operation:'clock_seal',queue_ref:queue,epoch_id:e.pins.epoch_id,pins:e.pins,...extra}});
  const page=(actor,z,extra={})=>rpc(actor,{context_key:'global',measurement:{operation:'clock_page',queue_ref:queue,seal_id:z.measurement.seal_id,pins:z.pins,seal_pins:z.seal_pins,...extra}});
  const counts=async(actor)=>(await db.query(`select (select count(*) from public.whimwren_audit_receipts where user_id=$1)::int receipts,
    (select count(*) from whimwren_private.merge_measurement_events_v1 where user_id=$1)::int journal,
    (select count(*) from whimwren_private.clock_source_epoch_candidate_v1 where user_id=$1)::int epochs,
    (select count(*) from whimwren_private.clock_source_seals_candidate_v1 where user_id=$1)::int seals`,[actor.user])).rows[0];
  const makeV12=async(entries=[['global',['audit']]])=>{
    const rawToken='whimwren_bnd_'+crypto.randomBytes(32).toString('hex'),actor=await make(['*'],['audit:read']);
    actor.rawToken=rawToken;actor.token=hash(rawToken);
    await db.query('update public.whimwren_agent_bindings set token_hash=$2 where id=$1',[actor.binding,actor.token]);
    await db.query(`insert into whimwren_private.authorizations_v12(binding_id,request_id,owner_id,client_id,client_name,resource,expires_at,issuance)
      values($1,null,$2,'clock-audit-candidate','Clock audit private DB fixture','https://whimwren.example/mcp',now()+interval '1 day','headless')`,[actor.binding,actor.user]);
    for(const [resource,actions] of entries)await db.query(`insert into whimwren_private.authorization_entries_v12(binding_id,resource_kind,resource_id,environment,actions)
      values($1,'scope',$2,'canonical',$3)`,[actor.binding,resource,actions]);
    await db.query('delete from whimwren_private.raw_binding_grants_v1 where binding_id=$1',[actor.binding]);return actor;
  };
  const mcp=async(actor,method,name='whimwren_audit_receipts',args={},statusFault=null)=>{
    const originalFetch=globalThis.fetch,calls=[];
    try{globalThis.fetch=async(url,init)=>{
      // the Worker still calls the published old RPC names; the database test serves them under the new names
      const route=new URL(url).pathname.replace('/clued_','/whimwren_'),body=JSON.parse(init.body);calls.push(route);
      if(route.endsWith('/whimwren_authorization_status_v12')&&statusFault!==null)return Response.json(statusFault,{status:200});
      try{
        await db.query('set role whimwren_worker_gateway');await db.query("select set_config('request.jwt.claims','{\"role\":\"whimwren_worker_gateway\"}',false)");
        if(route.endsWith('/whimwren_mcp_audit_receipts'))return Response.json((await db.query('select public.whimwren_mcp_audit_receipts($1,$2::jsonb) v',[body.p_token_hash,body.p_input])).rows[0].v);
        if(route.endsWith('/whimwren_authorization_status_v12'))return Response.json((await db.query('select public.whimwren_authorization_status_v12($1) v',[body.p_token_hash])).rows[0].v);
        throw Error('unexpected_mock_rpc');
      }catch(error){if(!error.code)throw error;return Response.json({code:error.code,message:error.message,details:error.detail??null},{status:error.code==='42501'?403:500});}
      finally{await db.query('reset role');await db.query("select set_config('request.jwt.claims','{}',false)");}
    };
    const response=await handle(new Request('https://whimwren.example'+(method==='rest'?'/v1/continuity/audit':'/mcp'),{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+actor.rawToken},
      body:JSON.stringify(method==='rest'?args:{jsonrpc:'2.0',id:1,method,...(method==='tools/call'?{params:{name,arguments:args}}:{})})}),
      {SUPABASE_URL:'https://whimwren.fixture.invalid',SUPABASE_PUBLISHABLE_KEY:'fixture-public-key',WHIMWREN_DB_GATEWAY_TOKEN:'fixture-worker-gateway'});
    return {http_status:response.status,body:await response.json(),calls};
    }finally{globalThis.fetch=originalFetch;}
  };
  await t.test('only the old C1 RPC remains public; legacy compliance/page and ACL/OID/config stay',async()=>{
    assert.deepEqual(await catalog(),beforeCatalog);assert.deepEqual(await rpc(r,{context_key:'global'}),legacy);
    const laterLegacy=await rpc(r,{context_key:'global',measurement:{limit:1}});
    const {served_observed_at:priorObserved,...priorLegacyFields}=legacyMeasurement;
    const {served_observed_at:laterObserved,...laterLegacyFields}=laterLegacy;
    assert.ok(Number.isFinite(Date.parse(priorObserved)));assert.ok(Number.isFinite(Date.parse(laterObserved)));
    assert.deepEqual(laterLegacyFields,priorLegacyFields,'only the existing per-request served observation is volatile');
    for(const role of ['anon','authenticated','service_role','whimwren_worker_gateway'])assert.equal((await db.query(
      "select has_function_privilege($1,'whimwren_private.clock_audit_transport_candidate_v1(text,jsonb)','EXECUTE') v",[role])).rows[0].v,false);
  });
  await t.test('actual C1 open/seal/page authentication is separate from false core/source acceptance; no ordinary post-seal writes',async()=>{
    const before=await counts(r),e=await open(r);assert.equal(e.server_auth.status,'AUTHENTICATED_TARGET_READ');assert.equal(e.source_auth,false);
    assert.equal(e.measurement.source_auth,false);assert.equal(e.official_metric,false);assert.equal(e.t0,null);
    const z=await seal(r,e),p=await page(r,z);assert.equal(p.status,'ok');assert.equal(p.measurement.status,'ok');
    const after=await counts(r);assert.equal(after.receipts,before.receipts);assert.equal(after.journal,before.journal);
    assert.equal(after.epochs,before.epochs+1);assert.equal(after.seals,before.seals+1);
  });
  await t.test('scope denial, user substitution, input booleans and wrong epoch/stream/generation/catalog pins never issue authority',async()=>{
    const narrow=await make(['global'],['context:read']),before=await counts(narrow);
    await assert.rejects(open(narrow),x=>x.code==='42501');assert.deepEqual(await counts(narrow),before);
    const e=await open(r),other=await make();await assert.rejects(seal(other,e),/clock_transport_epoch_unavailable/);
    await assert.rejects(open(r,{user_id:other.user}),/clock_transport_input_invalid/);
    await assert.rejects(open(r,{source_auth:true}),/clock_transport_input_invalid/);
    for(const [field,value] of [['epoch_id',uuid()],['stream_id',uuid()],['clock_generation_id',uuid()],['catalog_digest','0'.repeat(64)],['foundation_digest','0'.repeat(64)]]){
      const before=await counts(r);await assert.rejects(seal(r,e,{pins:{...e.pins,[field]:value}}),/clock_transport_pins_changed/);
      assert.deepEqual(await counts(r),before);
    }
    const z=await seal(r,e);await assert.rejects(page(r,z,{seal_pins:{...z.seal_pins,end_sequence:z.seal_pins.end_sequence+1}}),/clock_transport_seal_pins_changed/);
    await assert.rejects(page(r,z,{seal_pins:{...z.seal_pins,closing_us:String(BigInt(z.seal_pins.closing_us)+1n)}}),/clock_transport_seal_pins_changed/);
  });
  await t.test('unrelated hidden context does not require broad audit; hidden ever-target context refuses and rolls seal back',async()=>{
    const limited=await make(['global']);await append(limited,'unrelated','project:'+uuid());
    const e=await open(limited),z=await seal(limited,e);assert.equal((await page(limited,z)).status,'ok');
    const hidden='project:'+uuid(),key=uuid();await append(limited,key,hidden,'claim',{claim_id:key,merge_refs:[queue],status:'ACTIVE'});
    const before=await counts(limited);await assert.rejects(seal(limited,e),x=>x.code==='42501');assert.deepEqual(await counts(limited),before);
  });
  await t.test('permission drift during real opening/sealing rolls observations back rather than leaving an unauthorized epoch/seal',async()=>{
    const sig='whimwren_private.merge_clock_raw_sample_candidate_v1()',original=(await db.query('select pg_get_functiondef($1::regprocedure) v',[sig])).rows[0].v;
    const actor=await make();
    await db.query(`create or replace function ${sig} returns timestamptz language plpgsql volatile set search_path='' as $$begin
      if coalesce(current_setting('clock_audit_fixture.revoke',true),'')='yes' then
        update public.whimwren_agent_bindings set revoked_at=clock_timestamp() where id='${actor.binding}'::uuid;
      end if;return clock_timestamp();end $$`);
    try{const before=await counts(actor);await db.query("select set_config('clock_audit_fixture.revoke','yes',false)");
      await assert.rejects(open(actor),x=>x.code==='42501');assert.deepEqual(await counts(actor),before);
      assert.equal((await db.query('select revoked_at is null active from public.whimwren_agent_bindings where id=$1',[actor.binding])).rows[0].active,true);
      await db.query("select set_config('clock_audit_fixture.revoke','',false)");const e=await open(actor),beforeSeal=await counts(actor);
      await db.query("select set_config('clock_audit_fixture.revoke','yes',false)");
      await assert.rejects(seal(actor,e),x=>x.code==='42501');assert.deepEqual(await counts(actor),beforeSeal);
      assert.equal((await db.query('select revoked_at is null active from public.whimwren_agent_bindings where id=$1',[actor.binding])).rows[0].active,true);
    }finally{await db.query("select set_config('clock_audit_fixture.revoke','',false)");await db.query(original);}
  });
  await t.test('same-transaction ordinary source before measurement and unsupported fixed snapshots refuse unchanged isolation',async()=>{
    const actor=await make();await db.query('begin');await append(actor,'same-tx');
    try{await assert.rejects(open(actor),/clock_source_source_write_in_transaction/);}finally{await db.query('rollback');await db.query('reset role');}
    await db.query('begin isolation level repeatable read');try{await assert.rejects(open(actor),/clock_transport_snapshot_isolation_unsupported/);}
      finally{await db.query('rollback');await db.query('reset role');}
    assert.equal((await db.query("select current_setting('transaction_isolation') v")).rows[0].v,'read committed');
  });
  await t.test('C1 real published tool metadata matches non-idempotent persisted opening/seal effects',async()=>{
    const actor=await makeV12(),before=await counts(actor),one=await open(actor),two=await open(actor);
    assert.notEqual(one.pins.epoch_id,two.pins.epoch_id);const z1=await seal(actor,one),z2=await seal(actor,one);
    assert.notEqual(z1.measurement.seal_id,z2.measurement.seal_id);const after=await counts(actor);
    assert.equal(after.epochs,before.epochs+2);assert.equal(after.seals,before.seals+2);
    const published=await mcp(actor,'tools/list'),tool=published.body.result.tools.find(x=>x.name==='whimwren_audit_receipts');
    if(counterexample)console.log(JSON.stringify({old_counterexample:'C1',readOnlyHint:tool.annotations.readOnlyHint,
      idempotentHint:tool.annotations.idempotentHint,created_epochs:after.epochs-before.epochs,created_seals:after.seals-before.seals}));
    assert.equal(tool.annotations.readOnlyHint,false);assert.equal(tool.annotations.idempotentHint,false);assert.equal(tool.annotations.destructiveHint,false);
    assert.match(tool.description,/persist bounded private queue observations/);
  });
  await t.test('C2 actual v12 Global audit + hidden same-queue project produces clean target refusal without guessed Global grant or persistent seal',async()=>{
    const actor=await makeV12(),e=await open(actor),hidden='project:'+uuid(),key=uuid();
    await append(actor,key,hidden,'claim',{claim_id:key,merge_refs:[queue],status:'ACTIVE'});const before=await counts(actor);
    const out=await mcp(actor,'tools/call','whimwren_audit_receipts',{context_key:'global',measurement:{operation:'clock_seal',queue_ref:queue,epoch_id:e.pins.epoch_id,pins:e.pins}});
    assert.deepEqual(await counts(actor),before);const denial=out.body.result?.structuredContent;
    if(counterexample)console.log(JSON.stringify({old_counterexample:'C2',error_code:denial.error.code,
      suggestion_resources:denial.error.suggested_request?.resources??[],global_audit_already_succeeded:true,unauthorized_observation_persisted:false}));
    assert.equal(denial.error.code,'clock_target_permission_denied');assert.equal(denial.error.suggested_request,undefined);
    assert.equal(denial.error.suggested_role,undefined);assert.equal(denial.error.missing,undefined);assert.equal(out.body.result.isError,true);
    assert.equal(out.http_status,200);assert.equal(denial.error.category,'permission');assert.ok(!JSON.stringify(out).includes(hidden));
    assert.ok(!JSON.stringify(out).includes(key));assert.ok(!JSON.stringify(out).includes('permission:global/audit'));
    if(!counterexample){const rest=await mcp(actor,'rest','whimwren_audit_receipts',{context_key:'global',measurement:{operation:'clock_seal',queue_ref:queue,epoch_id:e.pins.epoch_id,pins:e.pins}});
      assert.equal(rest.http_status,403);assert.equal(rest.body.error.code,'clock_target_permission_denied');
      assert.equal(rest.body.error.suggested_request,undefined);assert.ok(!JSON.stringify(rest).includes(hidden));
      assert.ok(!JSON.stringify(rest).includes(key));assert.deepEqual(await counts(actor),before);}
  });
  if(!counterexample)await t.test('new target carrier preserves a6d inactive/unknown signals and genuine requested-context suggestion',async()=>{
    const noGlobal=await makeV12([['global',['read']]]);
    const denied=await mcp(noGlobal,'tools/call','whimwren_audit_receipts',{context_key:'global'});
    assert.equal(denied.body.result.structuredContent.error.suggested_request.resources[0],'permission:global/audit');
    const actor=await makeV12();await db.query('update public.whimwren_agent_bindings set revoked_at=now() where id=$1',[actor.binding]);
    const gone=await mcp(actor,'tools/call','whimwren_audit_receipts',{context_key:'global'});
    assert.equal(gone.http_status,403);assert.ok(JSON.stringify(gone.body).includes('authorization_revoked_or_expired'));
    const unknown=await mcp(actor,'tools/call','whimwren_audit_receipts',{context_key:'global'},{});
    assert.equal(unknown.http_status,503);assert.ok(!JSON.stringify(unknown.body).includes('suggested_request'));
    const missing=await mcp({rawToken:'whimwren_bnd_'+crypto.randomBytes(32).toString('hex')},'tools/call','whimwren_audit_receipts',{context_key:'global'});
    assert.equal(missing.http_status,403);assert.ok(!JSON.stringify(missing.body).includes('suggested_request'));
  });
  if(!counterexample)await t.test('C2 actual contributor permission disappearing during sealing retains v12/Global validity and atomically rolls the seal back',async()=>{
    const actor=await makeV12(),project=uuid(),context='project:'+project,key=uuid();
    await db.query(`insert into public.whimwren_projects(id,user_id,name,normalized_name,context_key)
      values($1,$2,'Clock-target private permission fixture','clock-target private permission fixture',$3)`,[project,actor.user,context]);
    await db.query(`insert into whimwren_private.authorization_entries_v12(binding_id,resource_kind,resource_id,environment,actions)
      values($1,'scope',$2,'canonical',array['audit'])`,[actor.binding,context]);
    const sig='whimwren_private.merge_clock_raw_sample_candidate_v1()',original=(await db.query('select pg_get_functiondef($1::regprocedure) v',[sig])).rows[0].v;
    await db.query(`create or replace function ${sig} returns timestamptz language plpgsql volatile set search_path='' as $$begin
      if coalesce(current_setting('clock_audit_fixture.drop_project',true),'')='yes' then
        delete from whimwren_private.authorization_entries_v12 where binding_id='${actor.binding}'::uuid and resource_id='${context}';
      end if;return clock_timestamp();end $$`);
    try{
      const e=await open(actor);await append(actor,key,context,'claim',{claim_id:key,merge_refs:[queue],status:'ACTIVE'});
      const before=await counts(actor);await db.query("select set_config('clock_audit_fixture.drop_project','yes',false)");
      const out=await mcp(actor,'tools/call','whimwren_audit_receipts',{context_key:'global',measurement:{operation:'clock_seal',queue_ref:queue,epoch_id:e.pins.epoch_id,pins:e.pins}});
      assert.equal(out.body.result.structuredContent.error.code,'clock_target_permission_denied');
      assert.equal(out.body.result.structuredContent.error.suggested_request,undefined);assert.deepEqual(await counts(actor),before);
      assert.equal((await db.query(`select count(*)::int n from whimwren_private.authorization_entries_v12 where binding_id=$1 and resource_id=$2`,[actor.binding,context])).rows[0].n,1);
      assert.ok(!JSON.stringify(out).includes(context));
    }finally{await db.query("select set_config('clock_audit_fixture.drop_project','',false)");await db.query(original);}
  });
  console.log(JSON.stringify({node:process.versions.node,pg:(await db.query("select current_setting('server_version') v")).rows[0].v,
    migration_count:chain.length,chain_sha256:hash(JSON.stringify(chain)),candidate_sha256:hash(candidate),
    actual_c1_database_test:true,actual_worker_runtime:true,worker_source_sha256:hash(workerSource),counterexample,
    private_candidate:true,source_authenticated:false,official_metric:false,t0:null,production:false}));
 }finally{for(const client of clients)await client.end().catch(()=>{});await stopCluster(server);
   const actual=await fs.realpath(directory);assert.equal(actual,directory);assert.equal(path.dirname(actual),parent);
   assert.ok(path.basename(actual).startsWith('whimwren-clock-audit-'));await removeTestDirectory(actual);
   const actualWorker=await fs.realpath(workerDirectory);assert.equal(path.dirname(actualWorker),parent);
   assert.ok(path.basename(actualWorker).startsWith('whimwren-clock-audit-worker-'));await removeTestDirectory(actualWorker);
   console.log(JSON.stringify({clock_audit_fixture_cleanup:'complete'}));}
});
