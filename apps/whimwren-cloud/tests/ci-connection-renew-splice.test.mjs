// A dead CI connection exchanged while the Owner's approval is pending, spliced end to end (task 5639a11b; the parts had their own
// tests, none joined them): the migrated database with no standing Decision and the Owner's automatic approval off -> the serving Worker's renewal route
// (ci-node-gateway-v1.ts) -> a freshly compiled SwapBroker.cs answering --renew-ci-once -> the real Wait-FleetConnectionExchange
// writing a real install progress record (test-exchange-splice.ps1). The Owner approves through the server's own Grant path during
// the second recorded wait; the first ask after it must install the successor.
//
// Test-side seams only, no production judgement changed: the broker runs as this user with a fixture P-256 identity key and a
// file store under a temporary directory (ReinstallOnce's LocalSystem check, RenewalKey.Open, the fixed resident root and the
// RenewalFiles ACL store are replaced in a copy of its text; its output, exception mapping, Renewal.Run, the gateway client and the
// real HTTP Post/DecodeResponse are compiled unchanged); its two production URLs are carried to a loopback edge that forwards the
// renewal to the Worker (with CF-Connecting-IP, as Cloudflare adds it) and the connection self-check to the database as anon
// (PostgREST's error shape); the wait between asks is recorded, not slept.
// Windows only (csc, Windows PowerShell 5.1): it belongs to a win32 suite.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { digest, schedulingFixture } from './ci-scheduling-stage1-fixture.mjs';
import { setWorkerGatewayCaller } from './worker-gateway-caller-fixture.mjs';
import { loadContinuityWorker } from './worker-continuity-loader.mjs';
import { removeTestDirectory } from './cluster-cleanup.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const windows = path.join(repo, 'work/independent-ci-resident-v1/windows');
const v2 = path.join(repo, 'work/actions-hosted-migration/independent-ci-v1/src/resident-v2/windows');
const fleetTest = path.join(repo, 'work/independent-ci-resident-v1/rollout/fleet/test/test-exchange-splice.ps1');
const contractFile = path.join(repo, 'apps/whimwren-cloud/worker/ci-connection-renew.contract.json');
const pin = token => createHash('sha256').update('whimwren.independent-ci.ci-binding-pin/1\0' + token).digest('hex');

// ReinstallOnce as written in SwapBroker.cs, with each machine-bound piece replaced exactly once.
function reinstallOnce(source) {
  const start = source.indexOf('internal static int ReinstallOnce(');
  assert.ok(start > 0, 'SwapBroker.cs has ReinstallOnce');
  let depth = 0, end = source.indexOf('{', start);
  for (; end < source.length; end++) {
    if (source[end] === '{') depth++;
    else if (source[end] === '}' && --depth === 0) break;
  }
  let text = source.slice(start, end + 1);
  for (const [from, to] of [
    ['using(var identity=WindowsIdentity.GetCurrent()) Renewal.Require(identity.IsSystem,"RENEW_IDENTITY_KEY_UNAVAILABLE");', '/* seam: LocalSystem */'],
    ['RenewalKey.Open()', 'SpliceSeam.Key()'],
    ['OpenForReinstall(NodeProfileV2.FixedResidentRoot,contract,key)', 'SpliceSeam.Gateway(contract)'],
    ['new RenewalFiles(NodeProfileV2.FixedResidentRoot,"ci",controllerSid)', 'SpliceSeam.Store()'],
  ]) {
    assert.equal(text.split(from).length, 2, 'ReinstallOnce holds exactly one ' + from);
    text = text.replace(from, () => to);
  }
  return text;
}

const harness = body => `using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Runtime.ExceptionServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
static class SpliceSeam {
  static Dictionary<string,object> seam;
  static Dictionary<string,object> Seam() {
    if(seam==null) seam=new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(File.ReadAllText(Environment.GetEnvironmentVariable("WHIMWREN_SPLICE_SEAM")));
    return seam;
  }
  static string S(string k) { return (string)Seam()[k]; }
  sealed class NoKey : IDisposable { public void Dispose() {} }
  internal static IDisposable Key() { return new NoKey(); }
  static byte[] B64u(string s) { s=s.Replace('-','+').Replace('_','/'); while(s.Length%4!=0) s+="="; return Convert.FromBase64String(s); }
  // The node identity key's signature over the same hash RenewalKey signs (P-256, IEEE P1363), from a fixture key.
  static string Sign(string canonical) {
    var jwk=(Dictionary<string,object>)Seam()["jwk"];
    var blob=new byte[104];
    BitConverter.GetBytes(0x32534345).CopyTo(blob,0); BitConverter.GetBytes(32).CopyTo(blob,4);
    B64u((string)jwk["x"]).CopyTo(blob,8); B64u((string)jwk["y"]).CopyTo(blob,40); B64u((string)jwk["d"]).CopyTo(blob,72);
    using(var key=CngKey.Import(blob,CngKeyBlobFormat.EccPrivateBlob)) using(var ec=new ECDsaCng(key))
      return Renewal.Base64Url(ec.SignHash(RenewalKey.SignatureHash(canonical)));
  }
  // The gateway OpenForReinstall builds, from the fixture installation; every URL it posts to keeps its host as the first path
  // segment on the loopback edge, through the broker's own Post.
  internal static RenewalGateway Gateway(string contract) {
    var policy=new RenewalPolicy(contract);
    var post=typeof(RenewalGateway).GetMethod("Post",BindingFlags.NonPublic|BindingFlags.Static,null,
      new[]{typeof(string),typeof(string),typeof(string),typeof(RenewalPolicy)},null);
    string edge=S("edge");
    return new RenewalGateway((Dictionary<string,object>)Seam()["installation"],S("identity"),"ci",S("fingerprint"),Sign,(url,publishable,body)=>{
      var u=new Uri(url);
      try { return (Dictionary<string,object>)post.Invoke(null,new object[]{edge+"/"+u.Host+u.AbsolutePath,publishable,body,policy}); }
      catch(TargetInvocationException e) { ExceptionDispatchInfo.Capture(e.InnerException).Throw(); throw; }
    });
  }
  internal static Renewal.Store Store() { return new FileStore(S("store")); }
  sealed class FileStore : Renewal.Store {
    readonly string dir;
    internal FileStore(string d) { dir=d; }
    string P(string slot) { return Path.Combine(dir,slot); }
    public override string Read(string slot) { return File.Exists(P(slot)) ? File.ReadAllText(P(slot),Renewal.Utf8) : null; }
    public override void Put(string slot,string value) { File.WriteAllText(P(slot),value,Renewal.Utf8); }
    public override void ClearIntent() { File.Delete(P("intent")); }
  }
}
static class SpliceBroker {
${body}
}
static class SpliceHarness {
  static void Main(string[] args) {
    string log=Environment.GetEnvironmentVariable("WHIMWREN_SPLICE_LOG");
    AppDomain.CurrentDomain.FirstChanceException+=(s,e)=>{ if(!(e.Exception is BrokerRefusal)) try { File.AppendAllText(log,e.Exception+"\\n"); } catch {} };
    if(args.Length==3 && args[0]=="--renew-ci-once") { Environment.ExitCode=SpliceBroker.ReinstallOnce(args[1],args[2]); return; }
    Environment.ExitCode=2;
  }
}
`;

function run(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, windowsHide: true });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

test('pending exchange: database without a standing Decision, Worker, compiled broker, real wait and progress', async t => {
  const f = await schedulingFixture();
  const work = await mkdtemp(path.join(os.tmpdir(), 'whimwren-renew-splice-'));
  let server;
  try {
    const sql = async (q, args) => (await f.admin.query(q, args)).rows[0];
    const contract = JSON.parse(await readFile(contractFile, 'utf8'));
    assert.equal((await sql('select count(*)::int n from whimwren_private.ci_renew_standing_decision_v1')).n, 0, 'no standing Decision');
    // Since 76b9825e a renewal follows the Owner's automatic approval switch (on in the fixture): with it on the first ask is
    // approved and committed in the same call. The Owner turns it off through the real switch, as ci-connection-renew-db.test.mjs
    // does, so the request waits for the Owner's own confirmation.
    const switchState = (await f.native('whimwren_owner_grants_list_v1', {})).auto_approve;
    assert.equal(switchState.on, true);
    f.committed(await f.native('whimwren_owner_auto_approve_set_v1', { enabled: false, base_version: switchState.version }));

    // The Worker's renewal route over the migrated database (the same bridge as ci-connection-renew-db.test.mjs).
    const worker = await loadContinuityWorker();
    await setWorkerGatewayCaller(f.gateway);
    const gateway = async (q, args) => (await f.gateway.query(q, args)).rows[0].v;
    const allowed = { limit: async () => ({ success: true }) };
    const env = { WHIMWREN_DB_GATEWAY_TOKEN: 'fixture-gateway', CI_RENEW_SOURCE_LIMIT: allowed, CI_RENEW_IDENTITY_LIMIT: allowed };
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      const rpc = new URL(url).pathname.split('/').pop();
      const p = JSON.parse(init.body);
      if (rpc === 'whimwren_ci_connection_renew_trust_v1')
        return Response.json(await gateway('select public.whimwren_ci_connection_renew_trust_v1($1,$2,$3,$4) v',
          [p.p_project_id, p.p_node_id, p.p_fingerprint, p.p_source]));
      assert.equal(rpc, 'whimwren_ci_connection_renew_v1');
      return Response.json(await gateway('select public.whimwren_ci_connection_renew_v1($1) v', [p.p_input]));
    });

    // One registered, approved node whose CI connection has expired and been swept.
    const scope = 'project:' + f.project;
    const preview = await f.native('whimwren_headless_binding_confirmation_issue_v1', { label: 'splice-node', days: 30,
      selected: [{ resource_kind: 'scope', resource_id: scope, environment: 'canonical', actions: ['read'] }] });
    const old = f.committed(await f.native('whimwren_headless_binding_issue_v1', {
      confirmation_token: preview.confirmation_token, view_digest: preview.view_digest }));
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const pub = pair.publicKey.export({ format: 'jwk' });
    const node = f.committed(await f.native('whimwren_ci_node_registration_v1', { ...f.registration(), name: 'Splice node',
      binding_id: old.binding_id, identity_public_jwk: { crv: pub.crv, kty: pub.kty, x: pub.x, y: pub.y } }));
    await f.approve(node.node_id);
    const { identity_fingerprint: fingerprint } = await sql('select identity_fingerprint from whimwren_private.ci_nodes_v1 where node_id=$1', [node.node_id]);
    await sql("update whimwren_private.authorizations_v12 set expires_at=now()-interval '1 day' where binding_id=$1", [old.binding_id]);
    await sql('update whimwren_private.authorization_sources_v2 s set expires_at=a.expires_at from whimwren_private.authorizations_v12 a where a.binding_id=s.binding_id and a.binding_id=$1', [old.binding_id]);
    await sql('select whimwren_private.binding_expiry_sweep_v1()');

    // The loopback edge: renewal -> Worker, self-check -> database as anon, control -> the test.
    const anon = await f.connect('anon');
    const events = [];
    const pendings = [];
    let approvedAt = -1;
    const publishable = 'sb_publishable_splicefixture';
    const approve = async () => {
      const id = pendings[0].request_id;
      const c = await f.native('whimwren_owner_grant_confirmation_issue_v1', { request_id: id, choice: 'once' });
      assert.equal(c.status, 'issued', JSON.stringify(c));
      f.committed(await f.native('whimwren_owner_grant_v1', { confirmation_token: c.confirmation_token, view_digest: c.view_digest }));
      approvedAt = events.length;
      events.push('approved');
    };
    let sleeps = 0;
    server = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = Buffer.concat(chunks).toString('utf8');
        const url = new URL(req.url, 'http://edge');
        let status = 200, reply;
        if (url.pathname === '/whimwren.com/v1/ci/node/renew') {
          assert.equal(req.headers.apikey, undefined);
          const r = await worker.fetch(new Request(contract.endpoint, { method: 'POST',
            headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '198.51.100.77' }, body }), env);
          status = r.status; reply = await r.json();
          const input = JSON.parse(body);
          events.push('renew:' + (input.new_token_hash === null ? 'probe' : 'replace') + ':' + status + ':' + reply.status);
          if (status === 202) pendings.push(reply);
        } else if (/^\/fixture\.supabase\.co\/rest\/v1\/rpc\/(?:clued|whimwren)_ci_connection_self_v1$/.test(url.pathname)) {
          // the node calls the new name (whimwren_ci_connection_self_v1, B7); an older node the old-name shim. Each reaches the function it names.
          assert.equal(req.headers.apikey, publishable);
          const p = JSON.parse(body);
          const self = url.pathname.split('/').pop();
          try {
            reply = (await anon.query(`select public.${self}($1,$2) v`, [p.p_token_hash, JSON.stringify(p.p_input)])).rows[0].v;
          } catch (e) {
            // PostgREST's error document; 42501 for the anon role is 401.
            status = e.code === '42501' ? 401 : 400;
            reply = { code: e.code, details: e.detail ?? null, hint: e.hint ?? null, message: e.message };
          }
          events.push('self:' + status);
        } else if (url.pathname === '/control/sleep') {
          events.push('sleep:' + url.searchParams.get('seconds'));
          if (++sleeps === 2) await approve();
          reply = { ok: true };
        } else { status = 404; reply = { error: 'unknown ' + url.pathname }; }
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply));
      } catch (e) {
        events.push('edge-error:' + e.message);
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(e.message) }));
      }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const edge = 'http://127.0.0.1:' + server.address().port;

    // The broker, compiled the way Invoke-FleetConnectionExchange compiles it, plus the harness entry.
    const fw = path.join(process.env.windir || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319');
    const harnessFile = path.join(work, 'SpliceHarness.cs');
    await writeFile(harnessFile, harness(reinstallOnce(await readFile(path.join(windows, 'SwapBroker.cs'), 'utf8'))));
    const exe = path.join(work, 'SwapBroker.exe');
    const compiled = await run(path.join(fw, 'csc.exe'), ['/nologo', '/noconfig', '/target:exe', '/optimize+', '/main:SpliceHarness', '/out:' + exe,
      ...['System.dll', 'System.Core.dll', 'System.ServiceProcess.dll', 'System.Web.Extensions.dll'].map(d => '/reference:' + path.join(fw, d)),
      path.join(windows, 'SwapBroker.cs'), path.join(v2, 'ResidentScmV2.cs'), path.join(v2, 'ScmPidHandshakeV2.cs'), path.join(v2, 'NodeProfileV2.cs'), harnessFile], {});
    assert.equal(compiled.code, 0, compiled.stdout + compiled.stderr);

    const store = path.join(work, 'store');
    await mkdir(store);
    await writeFile(path.join(store, 'token'), old.token);
    const seam = path.join(work, 'seam.json');
    await writeFile(seam, JSON.stringify({ edge, store, identity: digest('splice node identity'), fingerprint,
      jwk: pair.privateKey.export({ format: 'jwk' }),
      installation: { scope, supabaseUrl: 'https://fixture.supabase.co', publishableKey: publishable,
        ciPrincipalBindingId: old.binding_id, ciTokenPinSha256: pin(old.token) } }));
    const log = path.join(work, 'broker-exceptions.log');

    const ps = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fleetTest,
      '-Broker', exe, '-Contract', contractFile, '-Control', edge, '-ProgressRoot', path.join(work, 'progress')],
    { env: { ...process.env, WHIMWREN_SPLICE_SEAM: seam, WHIMWREN_SPLICE_LOG: log, CLUED_UNDER_TEST: '1' } });
    const line = ps.stdout.split(/\r?\n/).find(l => l.startsWith('SPLICE-RESULT '));
    const brokerLog = await readFile(log, 'utf8').catch(() => '');
    const where = '\nexit=' + ps.code + '\nstdout=' + ps.stdout + '\nstderr=' + ps.stderr + '\nevents=' + events.join(',') + '\nbroker=' + brokerLog;
    assert.ok(line, 'the wait reported' + where);
    const r = JSON.parse(line.slice('SPLICE-RESULT '.length));
    const answers = r.answers.map(a => JSON.parse(a));

    // The first ask was refused for approval: 202 with the contract's interval, one request.
    assert.ok(pendings.length >= 1, where);
    const request = pendings[0].request_id;
    assert.ok(pendings.every(p => p.request_id === request && p.retry_after_seconds === contract.pending_retry_seconds), where);
    assert.equal(answers[0].code, 'RENEW_PENDING_APPROVAL', where);
    assert.equal(answers[0].grantRequestId, request);
    // Every wait was the contract's interval, recorded, not slept: one before the approval, one during which it happened.
    assert.deepEqual(r.sleeps, [contract.pending_retry_seconds, contract.pending_retry_seconds], where);
    // The first ask after the approval installed the successor and ended the wait.
    assert.equal(answers.length, 3, where);
    assert.equal(answers[1].code, 'RENEW_PENDING_APPROVAL');
    assert.equal(answers[1].grantRequestId, request);
    assert.ok(approvedAt > 0 && events.slice(approvedAt + 1).filter(e => e.startsWith('renew:replace')).length === 1, where);
    assert.match(events.slice(approvedAt + 1).find(e => e.startsWith('renew:replace')), /^renew:replace:200:committed$/, where);
    assert.equal(answers[2].code, null, where);
    assert.equal(answers[2].bindingGeneration, 2);
    assert.equal(r.result, null);
    // The successor is in the store and the server knows it as this node's connection.
    const token = (await readFile(path.join(store, 'token'), 'utf8')).trim();
    assert.notEqual(token, old.token);
    const self = (await anon.query('select public.whimwren_ci_connection_self_v1($1,$2) v', [digest(token), JSON.stringify({ scope })])).rows[0].v;
    assert.equal(self.status, 'ok');
    assert.equal(self.binding_id, answers[2].bindingId);
    assert.equal(self.node.node_id, node.node_id);

    // The progress: one step for the wait, opened and closed in pairs, named by the request and its confirm link; DESK read it as
    // the head at every wait.
    const site = new URL(contract.endpoint).origin;
    const confirm = site + (pendings[0].confirm_path ?? '/confirm/' + request);
    assert.equal(confirm, site + '/confirm/' + request);
    const step = 'owner-approval-' + request + ' confirm=' + confirm;
    assert.equal(r.site, site);
    assert.deepEqual(r.progress, ['run/start//running', 'connect/start//running', 'connect/step-start/' + step + '/running',
      'connect/step-end/' + step + '/ok', 'connect/end//ok'], where);
    assert.deepEqual(r.heads, ['connect/' + step, 'connect/' + step]);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await f.close();
    await removeTestDirectory(work);
  }
});
