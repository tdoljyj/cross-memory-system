// Offline checks of WhimwrenCISwapBroker's pure parts (review MINOR-2), compiled with SwapBroker.cs and the
// Source v2 SCM files into a scratch directory by test-broker.ps1 (/main:BrokerPureTests). Touches only a
// temporary directory; no service, SCM handle or host path is used.
using System;
using System.IO;
using System.Collections.Generic;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Web.Script.Serialization;

public static class BrokerPureTests
{
    [StructLayout(LayoutKind.Sequential)] struct AccessRequest { public uint Access; public IntPtr Self, Types; public uint Count; public IntPtr Arguments; }
    [StructLayout(LayoutKind.Sequential)] struct AccessReply { public uint Count; public IntPtr Granted, Sacl, Error; }
    [DllImport("authz.dll", SetLastError=true)] static extern bool AuthzInitializeResourceManager(uint flags,IntPtr a,IntPtr b,IntPtr c,string name,out IntPtr manager);
    [DllImport("authz.dll", SetLastError=true)] static extern bool AuthzInitializeContextFromSid(uint flags,byte[] sid,IntPtr manager,IntPtr expires,long id,IntPtr data,out IntPtr context);
    [DllImport("authz.dll", SetLastError=true)] static extern bool AuthzAccessCheck(uint flags,IntPtr context,ref AccessRequest request,IntPtr audit,
        byte[] descriptor,IntPtr more,uint moreCount,ref AccessReply reply,IntPtr results);
    [DllImport("authz.dll")] static extern bool AuthzFreeContext(IntPtr context);
    [DllImport("authz.dll")] static extern bool AuthzFreeResourceManager(IntPtr manager);
    static bool Access(string dir,string identity,uint mask) {
        byte[] descriptor=Directory.GetAccessControl(dir).GetSecurityDescriptorBinaryForm();
        var sid=new SecurityIdentifier(identity);var bytes=new byte[sid.BinaryLength];sid.GetBinaryForm(bytes,0);
        IntPtr manager,context;
        if(!AuthzInitializeResourceManager(1,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero,null,out manager)) throw new Exception("AuthzInitializeResourceManager");
        try {
            if(!AuthzInitializeContextFromSid(2,bytes,manager,IntPtr.Zero,0,IntPtr.Zero,out context)) throw new Exception("AuthzInitializeContextFromSid");
            var result=Marshal.AllocHGlobal(8);
            try {
                var request=new AccessRequest{Access=mask};
                var reply=new AccessReply{Count=1,Granted=result,Error=IntPtr.Add(result,4)};
                if(!AuthzAccessCheck(0,context,ref request,IntPtr.Zero,descriptor,IntPtr.Zero,0,ref reply,IntPtr.Zero)) throw new Exception("AuthzAccessCheck");
                return Marshal.ReadInt32(reply.Error)==0 && ((uint)Marshal.ReadInt32(reply.Granted)&mask)==mask;
            } finally { Marshal.FreeHGlobal(result); AuthzFreeContext(context); }
        } finally { AuthzFreeResourceManager(manager); }
    }
    static int n;
    static void Yes(bool ok, string what) { if (!ok) throw new Exception("FAILED:" + what); n++; }
    static void Refused(Action a, string code, string what)
    {
        try { a(); } catch (BrokerRefusal r) { Yes(r.Code == code, what + ":" + r.Code); return; }
        throw new Exception("NOT_REFUSED:" + what);
    }
    static Action<string,string> ReinstallTaskFixture(string delivery) {
        return (sid,expected)=> {
            var script=Path.Combine(delivery,"interactive.ps1");
            Renewal.Require(File.Exists(script) && SwapBroker.ShaFile(script)==expected,"FLEET_REINSTALL_ENTRY_CHANGED");
            var fixture=Path.Combine(delivery,"task.fixture.json");
            Renewal.Require(File.Exists(fixture) && Equals(Renewal.Object(File.ReadAllText(fixture))["enabled"],true),
                "FLEET_REINSTALL_TASK_READBACK_MISMATCH");
        };
    }
    static Dictionary<string,object> Profile(){return new Dictionary<string,object>{{"contract",NodeProfileV2.Contract},{"nodeName","company-node"},{"hostname","COMPANY-01"},{"ownerSid","S-1-5-21-9-8-7-1105"},{"ownerProfileDirectory","C:\\Users\\company-owner"},{"controllerSid","S-1-5-21-9-8-7-1016"},{"runnerService","actions.runner.tdoljyj-cross-memory-system.whimwren-ci-company-01"},{"mutationMutex","Global\\WhimwrenControlControllerMutationV1-COMPANY-01-1016"},{"wslDistribution","Company-24.04"}};}
    static void ProfileConfigCases(){
        var map=Profile();var node=NodeProfileV2.FromDictionary(map);string acceptance=new string('a',64);
        NodeProfileV2.BindForProcess(node,acceptance);Yes(ResidentScmV2.Name==node.RunnerService&&ResidentScmV2.ControllerSid==node.ControllerSid&&ResidentScmV2.MutationMutexName==node.MutationMutex,"company-profile-consumed");
        Func<Dictionary<string,object>,byte[]> raw=v=>Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(v));
        var config=new Dictionary<string,object>{{"contract","whimwren.independent-ci.swap-broker-config/3"},{"helper",new Dictionary<string,object>{{"name","controller-formal-generic-v2.exe"},{"sha256",new string('b',64)}}},{"originalBinary","\"C:\\ProgramData\\WhimwrenControl\\runner\\bin\\RunnerService.exe\""},{"stableDigest",new string('c',64)},{"node",map},{"nodeProfileSha256",node.Sha256},{"acceptanceSha256",acceptance}};
        var accepted=SwapBroker.ParseConfig(raw(config),node.Sha256);Yes(accepted.Node.CanonicalJson==node.CanonicalJson&&accepted.AcceptanceSha256==acceptance,"broker-full-profile-contract");
        var bad=new Dictionary<string,object>(config);bad["nodeProfileSha256"]=new string('d',64);Refused(()=>SwapBroker.ParseConfig(raw(bad),node.Sha256),"BROKER_CONFIG_CHANGED","broker-profile-pin");
        bad=new Dictionary<string,object>(config);bad["acceptanceSha256"]=acceptance+"\n";Refused(()=>SwapBroker.ParseConfig(raw(bad),node.Sha256),"BROKER_CONFIG_CHANGED","broker-acceptance-LF");
        bad=new Dictionary<string,object>(config);bad["contract"]="whimwren.independent-ci.swap-broker-config/2";Refused(()=>SwapBroker.ParseConfig(raw(bad),node.Sha256),"BROKER_CONFIG_CHANGED","no-old-profileless-config");
        bad=new Dictionary<string,object>(config);bad["extra"]="x";Refused(()=>SwapBroker.ParseConfig(raw(bad),node.Sha256),"BROKER_CONFIG_CHANGED","broker-extra-field");
        var n2=new Dictionary<string,object>(map);n2["controllerSid"]="S-1-5-21-9-8-7-1017";n2["mutationMutex"]="Global\\WhimwrenControlControllerMutationV1-COMPANY-01-1017";bad=new Dictionary<string,object>(config);bad["node"]=n2;Refused(()=>SwapBroker.ParseConfig(raw(bad),node.Sha256),"BROKER_CONFIG_CHANGED","broker-cross-profile");
        // The validated object copies strings and does not retain caller-owned mutable dictionaries.
        map["hostname"]="CHANGED";Yes(node.Hostname=="COMPANY-01"&&NodeProfileV2.Current.Hostname=="COMPANY-01","immutable-profile-after-input-mutation");
    }
    // c8e981aa R4: CheckPeers reads the downloaded acceptance-request.json under the metadata limit (16 MiB), not 256 KiB; the digest
    // pins its bytes. A request over 256 KiB whose digest matches passes; one whose bytes differ from the digest is refused.
    static void PeerRequestOver256KiB() {
        string root=Path.Combine(Path.GetTempPath(),"peer-request-"+Guid.NewGuid().ToString("N"));
        try {
            string source=new string('a',64);
            var bytes=new UTF8Encoding(false).GetBytes("{\"ciSourceManifestSha256\":\""+source+"\",\"pad\":\""+new string('x',300*1024)+"\"}");
            string sha=NodeProfileV2.HashBytes(bytes);
            string bundle=Path.Combine(root,"bundles","fleet-pull",sha);
            Directory.CreateDirectory(bundle);
            File.WriteAllBytes(Path.Combine(bundle,"fleet-node-g000037.acceptance-request.json"),bytes);
            var check=typeof(FleetPull).GetMethod("CheckPeers",BindingFlags.Static|BindingFlags.NonPublic);
            Yes(check!=null,"check-peers-callable");
            var target=new Dictionary<string,object>{{"version","g000037"},{"request_sha256",sha},{"other_sources",new System.Collections.ArrayList{source}}};
            try { check.Invoke(null,new object[]{root,target}); }
            catch (TargetInvocationException e) { throw new Exception("FAILED:check-peers-request-over-256KiB:"+(e.InnerException is BrokerRefusal ? ((BrokerRefusal)e.InnerException).Code : ""+e.InnerException)); }
            Yes(true,"check-peers-request-over-256KiB");
            bytes[bytes.Length-3]=(byte)'y';
            File.WriteAllBytes(Path.Combine(bundle,"fleet-node-g000037.acceptance-request.json"),bytes);
            try { check.Invoke(null,new object[]{root,target}); throw new Exception("NOT_REFUSED:check-peers-changed-bytes"); }
            catch (TargetInvocationException e) { Yes(e.InnerException is BrokerRefusal && ((BrokerRefusal)e.InnerException).Code=="FLEET_BROKER_FILE_CHANGED","check-peers-changed-bytes:"+e.InnerException); }
        } finally { try { Directory.Delete(root,true); } catch (IOException) { } }
    }
    static void FleetLockCases(string manifest) {
        var manifestEntry=typeof(SwapBroker).GetMethod("FleetManifestEntry",BindingFlags.Static|BindingFlags.NonPublic);
        var evaluate=typeof(SwapBroker).GetMethod("EvaluateFleetLockOutput",BindingFlags.Static|BindingFlags.NonPublic);
        Yes(manifestEntry!=null && evaluate!=null,"fleet lock parsing must be callable without host access");
        var entry=(Dictionary<string,object>)manifestEntry.Invoke(null,new object[]{manifest,"windows/fleet-file-locks.ps1"});
        Yes(Renewal.Str(entry,"sha256")=="d08744b2a76c535e00774ddbd0a846fdabd374f1b4b8b9f130943b6adaa7b4a2","manifest lock script pin");
        entry=(Dictionary<string,object>)manifestEntry.Invoke(null,new object[]{manifest,"windows/fleet-reinstall-interactive.ps1"});
        Yes(Renewal.Number(entry,"bytes")==20736,"manifest reinstall entry");
        const string empty=@"{""contract"":""whimwren.independent-ci.rehearsal-file-locks/1"",""status"":""OBSERVED"",
          ""rootProcesses"":[],""coverage"":""installed-public-binaries-only"",""directoryHandlesCovered"":false,
          ""secretsEnumerated"":false,""fileCount"":6,""lockers"":[],""external"":[],""unknownProcesses"":[],""clearance"":[],
          ""companionTaskObservation"":{""before"":""UNREADABLE"",""after"":""UNREADABLE"",""beforeCode"":""COMPANION_TASK_ACCESS_DENIED"",
          ""afterCode"":""COMPANION_TASK_ACCESS_DENIED"",""unverifiedTaskLockersRemainExternal"":true}}";
        Action<string,bool?,string,string> check=(output,clear,code,refusals)=> {
            object[] call={output,null,null};
            var result=evaluate.Invoke(null,call);
            var reported=new JavaScriptSerializer().Serialize(call[2]);
            Yes(Equals(result,clear) && Equals(call[1],code) && reported==refusals,"lock result "+(code ?? "true")+" refusals "+reported);
        };
        const string refused=@"{""pid"":42,""startedFileTime"":134404244747549333,""image"":""node.exe"",""ownerSid"":""S-1-5-21-1-2-3-1001"",""reasons"":[""OWNER_NOT_NODE_ACCOUNT""]}";
        const string unreadable=@"{""pid"":43,""startedFileTime"":134404244747549400,""image"":""node.exe"",""ownerSid"":null,""reasons"":[""OWNER_UNREADABLE""]}";
        check(empty,true,null,"[]");
        check(empty.Replace(@"""external"":[]",@"""external"":[{""pid"":42,""startedFileTime"":134404244747549333,
          ""application"":""node.exe"",""service"":"""",""expected"":false,""identityPrecisionTicks"":null,""image"":""node.exe"",
          ""ownerSid"":""S-1-5-21-1-2-3-1001"",""reasons"":[""OWNER_NOT_NODE_ACCOUNT""]}]")
          .Replace(@"""unknownProcesses"":[]",@"""unknownProcesses"":["+refused+","+unreadable+"]"),false,"LOCKS_EXTERNAL","["+refused+","+unreadable+"]");
        check(empty.Replace(@"""unknownProcesses"":[]",@"""unknownProcesses"":[42]"),false,"LOCKS_UNKNOWN_PROCESS",@"[{""pid"":42}]");
        check(empty.Replace(@"""external"":[]",@"""external"":{}"),null,"LOCKS_OUTPUT_REFUSED","[]");
        check(empty.Replace(@"""secretsEnumerated"":false",@"""secretsEnumerated"":true"),null,"LOCKS_OUTPUT_REFUSED","[]");
        check("{",null,"LOCKS_OUTPUT_REFUSED","[]");
        Console.WriteLine("Fleet lock JSON: "+n+" cases");
    }

    // 11c4f590: the probe's verdict is the shared process clearance. `clearance` lists every classified process with its reason and
    // whether it blocks; only blocks refuse. A process that merely mentions the product path on its command line is information.
    static void FleetClearanceCases() {
        var evaluate=typeof(SwapBroker).GetMethod("EvaluateFleetLockOutput",BindingFlags.Static|BindingFlags.NonPublic);
        Yes(evaluate!=null,"fleet clearance evaluation must be callable without host access");
        const string empty=@"{""contract"":""whimwren.independent-ci.rehearsal-file-locks/1"",""status"":""OBSERVED"",
          ""rootProcesses"":[],""coverage"":""installed-public-binaries-only"",""directoryHandlesCovered"":false,
          ""secretsEnumerated"":false,""fileCount"":6,""lockers"":[],""external"":[],""unknownProcesses"":[],""clearance"":[]}";
        Func<string,object[]> run=output=> { object[] call={output,null,null}; call[0]=output; var r=evaluate.Invoke(null,call); return new object[]{r,call[1],new JavaScriptSerializer().Serialize(call[2])}; };
        const string commandLineOnly=@"{""pid"":51,""image"":""D:/elsewhere/editor.exe"",""reason"":""command-line"",""willEnd"":false,""blocks"":false}";
        var r1=run(empty.Replace(@"""clearance"":[]",@"""clearance"":["+commandLineOnly+"]"));
        Yes(Equals(r1[0],true) && r1[1]==null && (string)r1[2]=="[]","command-line-only process does not refuse the probe");
        const string blocking=@"{""pid"":52,""image"":""C:/ProgramData/CluedIndependentCI/resident/runtime/node.exe"",""reason"":""image"",""willEnd"":false,""blocks"":true}";
        var r2=run(empty.Replace(@"""clearance"":[]",@"""clearance"":["+commandLineOnly+","+blocking+"]"));
        Yes(Equals(r2[0],false) && (string)r2[1]=="LOCKS_UNKNOWN_PROCESS" && ((string)r2[2]).Contains("\"pid\":52") && !((string)r2[2]).Contains("\"pid\":51"),
          "a blocking clearance row refuses the probe and is named with its reason");
        var r3=run(empty.Replace(@",""clearance"":[]",""));
        Yes(r3[0]==null && (string)r3[1]=="LOCKS_OUTPUT_REFUSED","output without the clearance list is refused");
    }

    // efe16194 T6: CheckLaunch counts the node's own hold-after-install (the reason of its current receipt's installed version) as
    // idle; any other pause (the Owner's, an older version's hold, an own-version hold whose receipt is not the current one: current.json
    // and pending name another receipt hash) is still FLEET_WAITING_FOR_IDLE. The own case runs last.
    static void InstallHoldLaunchCases(string dir) {
        var check=typeof(FleetPull).GetMethod("CheckLaunch",BindingFlags.Static|BindingFlags.NonPublic);
        Yes(check!=null,"CheckLaunch callable without host access");
        var now=new DateTime(2026,12,5,1,0,0,DateTimeKind.Utc);
        string node="11111111-0000-4000-8000-000000000001", binding="11111111-0000-4000-8000-000000000002";
        var cases=new[]{ new[]{"no-pause",null,"OK"}, new[]{"owner-pause","owner-maintenance","FLEET_WAITING_FOR_IDLE"},
            new[]{"older-hold","fleet-node-reinstall-g000035-hold-after-install","FLEET_WAITING_FOR_IDLE"},
            new[]{"stale-receipt","fleet-node-reinstall-g000036-hold-after-install","FLEET_WAITING_FOR_IDLE"},
            new[]{"own-hold","fleet-node-reinstall-g000036-hold-after-install","OK"} };
        foreach (var c in cases) {
            string root=Path.Combine(dir,"hold-"+c[0]), delivery=Path.Combine(root,"fleet-delivery");
            foreach (var d in new[]{"install","upgrade","state","fleet-delivery"}) Directory.CreateDirectory(Path.Combine(root,d));
            string receipt="{\"installedPackage\":{\"version\":\"g000036\"}}";
            File.WriteAllText(Path.Combine(root,"install","install-receipt.json"),receipt);
            string receiptSha=c[0]=="stale-receipt" ? new string('d',64) : NodeProfileV2.HashBytes(Encoding.UTF8.GetBytes(receipt));
            File.WriteAllText(Path.Combine(root,"upgrade","current.json"),"{\"upgradeOrdinal\":1,\"installReceiptSha256\":\""+receiptSha+"\"}");
            if (c[1]!=null) File.WriteAllText(Path.Combine(root,"state","PAUSED.json"),"{\"source\":{\"reason\":\""+c[1]+
                "\",\"requestSha256\":\""+new string('f',64)+"\"},\"at\":\"2026-12-04T14:34:00.000Z\"}");
            string fp="{\"repository\":\"fixture/repo\",\"version\":\"g000037\",\"grant_id\":\"22222222-0000-4000-8000-000000000001\","+
                "\"receipt_id\":\"22222222-0000-4000-8000-000000000002\",\"accepted_at\":\"2026-12-05T00:00:00Z\","+
                "\"request_sha256\":\""+new string('a',64)+"\",\"archive_sha256\":\""+new string('b',64)+"\",\"acceptance_sha256\":\""+new string('c',64)+"\"}";
            string pending="{\"contract\":\"whimwren.independent-ci.fleet-reinstall/1\",\"nodeId\":\""+node+"\",\"bindingId\":\""+binding+
                "\",\"bindingGeneration\":1,\"upgradeOrdinal\":1,\"installReceiptSha256\":\""+receiptSha+
                "\",\"onDuty\":false,\"hasPeer\":false,\"expiresAt\":\"2026-12-05T01:05:00Z\",\"targetFingerprint\":"+fp+"}";
            File.WriteAllText(Path.Combine(delivery,"pending.json"),pending);
            var request=new FleetPull.LaunchRequest { Operation="33333333-0000-4000-8000-000000000001",Nonce="33333333-0000-4000-8000-000000000002",
                Directory=delivery,Delivery=delivery,Pending=Renewal.Object(pending),PointerHash=Renewal.Digest(pending) };
            var target=Renewal.Object(fp);
            target["reinstall_eligible"]=true; target["has_other_healthy"]=false; target["reinstall_busy"]=false;
            var live=new Renewal.Connection { Node=node,Binding=binding,Generation=1,Expires=now.AddMinutes(5),OnDuty=false,FleetTarget=target };
            string got;
            try { check.Invoke(null,new object[]{root,request,live,(Func<bool>)(()=>true),now}); got="OK"; }
            catch (TargetInvocationException e) {
                var refusal=e.InnerException as BrokerRefusal;
                if (refusal==null) throw;
                got=refusal.Code;
            }
            Yes(got==c[2],"install-hold launch "+c[0]+" -> "+got);
        }
    }

    // 1942c168: a delivery renewed between two CheckLaunch rounds (the Broker rewrites pending.json: same operation, same request, a
    // new expiresAt) is stale, not changed: the refusal's code is FLEET_REINSTALL_DELIVERY_EXPIRED (the preflight retries), never
    // SUBJECT_CHANGED (FAILED). A pointer whose operationId or requestSha256 differs is still SUBJECT_CHANGED. Every mismatch is
    // still reported at once, and a step that cannot be read after an earlier mismatch is named UNREADABLE:<step>, not dropped.
    static void RenewedDeliveryLaunchCases(string dir) {
        var check=typeof(FleetPull).GetMethod("CheckLaunch",BindingFlags.Static|BindingFlags.NonPublic);
        Yes(check!=null,"CheckLaunch callable without host access");
        var now=new DateTime(2026,12,5,1,10,0,DateTimeKind.Utc);
        string node="11111111-0000-4000-8000-000000000001", binding="11111111-0000-4000-8000-000000000002";
        string operation="33333333-0000-4000-8000-000000000001", other="33333333-0000-4000-8000-000000000009";
        string receipt="{\"installedPackage\":{\"version\":\"g000036\"}}", request=new string('f',64);
        string receiptSha=NodeProfileV2.HashBytes(Encoding.UTF8.GetBytes(receipt));
        string fp="{\"repository\":\"fixture/repo\",\"version\":\"g000037\",\"grant_id\":\"22222222-0000-4000-8000-000000000001\","+
            "\"receipt_id\":\"22222222-0000-4000-8000-000000000002\",\"accepted_at\":\"2026-12-05T00:00:00Z\","+
            "\"request_sha256\":\""+new string('a',64)+"\",\"archive_sha256\":\""+new string('b',64)+"\",\"acceptance_sha256\":\""+new string('c',64)+"\"}";
        Func<string,string,string,string> pointer=(op,sha,expires)=>"{\"contract\":\"whimwren.independent-ci.fleet-reinstall/1\",\"operationId\":\""+op+
            "\",\"requestSha256\":\""+sha+"\",\"nodeId\":\""+node+"\",\"bindingId\":\""+binding+"\",\"bindingGeneration\":1,\"upgradeOrdinal\":1,"+
            "\"installReceiptSha256\":\""+receiptSha+"\",\"onDuty\":false,\"hasPeer\":false,\"expiresAt\":\""+expires+"\",\"targetFingerprint\":"+fp+"}";
        // name, operation on disk, request hash on disk, expiresAt on disk, binding generation live, current.json written, expected reasons
        var cases=new object[][]{
            new object[]{"renewed",operation,request,"2026-12-05T01:25:00Z",1L,true,"FLEET_REINSTALL_DELIVERY_EXPIRED"},
            new object[]{"other-operation",other,request,"2026-12-05T01:25:00Z",1L,true,"FLEET_REINSTALL_SUBJECT_CHANGED,FLEET_REINSTALL_DELIVERY_EXPIRED"},
            new object[]{"other-request",operation,new string('e',64),"2026-12-05T01:25:00Z",1L,true,"FLEET_REINSTALL_SUBJECT_CHANGED,FLEET_REINSTALL_DELIVERY_EXPIRED"},
            new object[]{"renewed-and-binding",operation,request,"2026-12-05T01:25:00Z",2L,true,"FLEET_REINSTALL_BINDING_CHANGED,FLEET_REINSTALL_DELIVERY_EXPIRED"},
            new object[]{"other-and-binding",other,request,"2026-12-05T01:25:00Z",2L,true,
                "FLEET_REINSTALL_BINDING_CHANGED,FLEET_REINSTALL_SUBJECT_CHANGED,FLEET_REINSTALL_DELIVERY_EXPIRED"},
            new object[]{"unreadable-after-mismatch",operation,request,"2026-12-05T01:25:00Z",2L,false,
                "FLEET_REINSTALL_BINDING_CHANGED,FLEET_REINSTALL_DELIVERY_EXPIRED,UNREADABLE:current"} };
        foreach (var c in cases) {
            string root=Path.Combine(dir,"renew-"+c[0]), delivery=Path.Combine(root,"fleet-delivery");
            foreach (var d in new[]{"install","upgrade","state","fleet-delivery"}) Directory.CreateDirectory(Path.Combine(root,d));
            if ((bool)c[5]) File.WriteAllText(Path.Combine(root,"upgrade","current.json"),"{\"upgradeOrdinal\":1,\"installReceiptSha256\":\""+receiptSha+"\"}");
            string first=pointer(operation,request,"2026-12-05T01:05:00Z");
            File.WriteAllText(Path.Combine(delivery,"pending.json"),pointer((string)c[1],(string)c[2],(string)c[3]));
            var launch=new FleetPull.LaunchRequest { Operation=operation,Nonce="33333333-0000-4000-8000-000000000002",
                Directory=delivery,Delivery=delivery,Pending=Renewal.Object(first),PointerHash=Renewal.Digest(first) };
            var target=Renewal.Object(fp);
            target["reinstall_eligible"]=true; target["has_other_healthy"]=false; target["reinstall_busy"]=false;
            var live=new Renewal.Connection { Node=node,Binding=binding,Generation=(long)c[4],Expires=now.AddMinutes(5),OnDuty=false,FleetTarget=target };
            string code=null, reasons=null;
            try { check.Invoke(null,new object[]{root,launch,live,(Func<bool>)(()=>true),now}); }
            catch (TargetInvocationException e) {
                var refusal=e.InnerException as BrokerRefusal;
                if (refusal==null) throw;
                code=refusal.Code; reasons=refusal.Reasons==null ? null : string.Join(",",refusal.Reasons);
            }
            string expected=(string)c[6];
            Yes(code==expected.Split(',')[0] && reasons==expected,"renewed-delivery launch "+c[0]+" -> "+code+" ["+reasons+"]");
        }
    }

    // a678486c: the server's refusal reasons (upper-cased only) must reach the fleet-pull answer; a server that
    // sends no reason-code-shaped text keeps the old RENEW_GATEWAY_REFUSED. Mirrors the removed RenewalTests case.
    static void FleetDelistCarriesServerReasons() {
        string operation="20000000-0000-4000-8000-000000000001", targetGrant="20000000-0000-4000-8000-000000000002", node="20000000-0000-4000-8000-000000000003";
        Func<string,string,string> error=(details,message)=>Renewal.Json(new Dictionary<string,object>{
            {"code","55000"},{"details",details},{"hint",null},{"message",message}});
        string body=error("fleet_maintenance_last_node,fleet_in_place_capability_unverified","fleet_maintenance_last_node");
        Func<RenewalGateway> open=()=>new RenewalGateway(new Dictionary<string,object>{{"scope","global"},{"supabaseUrl","https://fixture.supabase.co"},
            {"publishableKey","sb_publishable_fixture"},{"ciPrincipalBindingId","20000000-0000-4000-8000-000000000004"},
            {"ciTokenPinSha256",new string('a',64)}},
            new string('a',64),"ci",new string('b',64),raw=>"fixture",(url,key,raw)=>RenewalGateway.DecodeResponse(500,body,null));
        Func<Renewal.Connection> live=()=>new Renewal.Connection { Node=node,Generation=1,OnDuty=false,FleetTarget=new Dictionary<string,object> {
            {"grant_id",targetGrant},{"operation_id",null},{"install_ready",false},{"has_other_healthy",false},
            {"holder_package",new Dictionary<string,object>{{"maintenance","available"}}} } };
        try { open().DelistForUpgrade(new string('c',64),live(),operation,targetGrant); throw new Exception("expected refusal"); }
        catch(BrokerRefusal e) {
            Yes(e.Code=="FLEET_MAINTENANCE_LAST_NODE","server reason must reach the fleet-pull answer, got "+e.Code);
            Yes(e.Reasons!=null && string.Join(",",e.Reasons)=="FLEET_MAINTENANCE_LAST_NODE,FLEET_IN_PLACE_CAPABILITY_UNVERIFIED","every server reason");
            var answer=FleetPull.Refused(Path.GetTempPath(),node,targetGrant,e);
            Yes(Renewal.Str(answer,"code")=="FLEET_MAINTENANCE_LAST_NODE" && ((string[])answer["codes"]).Length==2,"answer lists every reason");
        }
        // An old server sends only the message: one reason, reported.
        body=error(null,"fleet_maintenance_handover_first");
        try { open().DelistForUpgrade(new string('c',64),live(),operation,targetGrant); throw new Exception("expected refusal"); }
        catch(BrokerRefusal e) { Yes(e.Code=="FLEET_MAINTENANCE_HANDOVER_FIRST" && e.Reasons!=null && e.Reasons.Length==1,"old server reports one reason"); }
        // Text that is not reason-code shaped is not carried: the old code stays.
        body=error(null,"permission denied for function x");
        try { open().DelistForUpgrade(new string('c',64),live(),operation,targetGrant); throw new Exception("expected refusal"); }
        catch(BrokerRefusal e) { Yes(e.Code=="RENEW_GATEWAY_REFUSED","non-reason text keeps the old code"); }
    }

    // c2c9b2eb: a background probe must not skip its round while another probe holds the renewal lock; it waits
    // for the holder, and gives up only when the broker is stopping. Mirrors the removed RenewalTests case.
    static int probeBusy;
    static void BackgroundProbeWaitsForBusyHolder() {
        probeBusy=1;
        using(var stopped=new System.Threading.ManualResetEvent(false)) {
            var holder=new System.Threading.Thread(delegate() {
                System.Threading.Thread.Sleep(3*SwapBroker.RequestPollMs);
                System.Threading.Interlocked.Exchange(ref probeBusy,0);
            });
            holder.Start();
            Yes(SwapBroker.AcquireProbe(ref probeBusy,stopped) && probeBusy==1,"background probe must wait for the busy holder, not skip the round");
            holder.Join();
            // No more waiting once the service stops; a free lock is taken at once.
            stopped.Set();
            Yes(!SwapBroker.AcquireProbe(ref probeBusy,stopped) && probeBusy==1,"a stopping broker stops waiting");
            probeBusy=0;
            Yes(SwapBroker.AcquireProbe(ref probeBusy,stopped) && probeBusy==1,"a free lock is taken at once");
        }
    }

    // cbe653ca step 3: the runner JIT request body, built by the broker's own RunnerJit.Body and signed with a throwaway P-256 key the way
    // RenewalKey.Sign signs (SHA-256 over the canonical bytes, raw r||s, base64url); the test verifies it with the issuing Worker's code.
    static string RunnerJitSample(string slot) {
        using (var key = System.Security.Cryptography.CngKey.Create(System.Security.Cryptography.CngAlgorithm.ECDsaP256))
        using (var ec = new System.Security.Cryptography.ECDsaCng(key)) {
            var blob = key.Export(System.Security.Cryptography.CngKeyBlobFormat.EccPublicBlob);
            var x = new byte[32]; var y = new byte[32]; Array.Copy(blob, 8, x, 0, 32); Array.Copy(blob, 40, y, 0, 32);
            string bx = Renewal.Base64Url(x), by = Renewal.Base64Url(y);
            return Renewal.Json(RunnerJit.Body(slot, bx, by, RenewalKey.FingerprintOf(bx, by), DateTime.UtcNow,
                canonical => Renewal.Base64Url(ec.SignHash(RenewalKey.SignatureHash(canonical)))));
        }
    }
    static void RunnerJitCases() {
        string slot = "whimwren-ci-test-win-01";
        Func<string, string> sign = c => "sig";
        var body = RunnerJit.Body(slot, "X", "Y", new string('f', 64), new DateTime(2026, 12, 11, 1, 2, 3, DateTimeKind.Utc), c => { Yes(!c.Contains("signature"), "jit-signs-unsigned"); return "sig"; });
        Yes(string.Join(",", body.Keys) == "contract,identity_fingerprint,identity_public_jwk,issued_at,signature,slot", "jit-body-keys");
        Yes((string)body["issued_at"] == "2026-12-11T01:02:03.000Z" && (string)body["contract"] == "clued.ci-runner-jit/1", "jit-body-values");
        Refused(() => RunnerJit.Body("..\\x","X", "Y", "f", DateTime.UtcNow, sign), "RUNNER_JIT_REQUEST_REFUSED", "jit-body-slot");
        Yes(RunnerJit.Slot("{\"contract\":\"whimwren.independent-ci.runner-jit-request/1\",\"slot\":\"" + slot + "\"}") == slot, "jit-request");
        Refused(() => RunnerJit.Slot("{\"contract\":\"whimwren.independent-ci.runner-jit-request/1\",\"slot\":\"" + slot + "\",\"x\":1}"), "RUNNER_JIT_REQUEST_REFUSED", "jit-request-extra");
        Refused(() => RunnerJit.Slot("{\"contract\":\"whimwren.independent-ci.runner-jit-request/1\",\"slot\":\"C:\\\\x\"}"),"RUNNER_JIT_REQUEST_REFUSED", "jit-request-slot");
        Refused(() => RunnerJit.Slot("{"), "RUNNER_JIT_REQUEST_REFUSED", "jit-request-torn");
        var ok = RunnerJit.Decode(201, "{\"encoded_jit_config\":\"eyJhIjoxfQ==\",\"runner_id\":42}");
        Yes((bool)ok["ok"] && (string)ok["encoded_jit_config"] == "eyJhIjoxfQ==" && (long?)ok["runner_id"] == 42 && ((string[])ok["codes"]).Length == 0, "jit-201");
        var off = RunnerJit.Decode(404, "{\"codes\":[\"SLOT_DISABLED\",\"TIME_INVALID\"]}");
        Yes(!(bool)off["ok"] && string.Join(",", (string[])off["codes"]) == "SLOT_DISABLED,TIME_INVALID" && off["encoded_jit_config"] == null, "jit-404");
        Yes(string.Join(",", (string[])RunnerJit.Decode(409, "{\"codes\":[\"RUNNER_ONLINE\"]}")["codes"]) == "RUNNER_ONLINE", "jit-409");
        Refused(() => RunnerJit.Decode(201, "{\"encoded_jit_config\":\"\",\"runner_id\":42}"), "RUNNER_JIT_ISSUER_REFUSED", "jit-201-empty");
        Refused(() => RunnerJit.Decode(201, "{\"encoded_jit_config\":\"a b\",\"runner_id\":42}"), "RUNNER_JIT_ISSUER_REFUSED", "jit-201-shape");
        Refused(() => RunnerJit.Decode(500, "<html>"), "RUNNER_JIT_ISSUER_REFUSED", "jit-html");
        Refused(() => RunnerJit.Decode(403, "{\"codes\":[]}"), "RUNNER_JIT_ISSUER_REFUSED", "jit-no-code");
        Refused(() => RunnerJit.Decode(403, "{\"codes\":[\"a\\nb\"]}"), "RUNNER_JIT_ISSUER_REFUSED", "jit-code-shape");
        Yes(RunnerJit.Issuer == "https://clued-ci-runner-jit.tdoljef.workers.dev/v1/runner/jit", "jit-issuer-is-the-worker-endpoint");
        // cbe653ca step 4: the Linux slots sign through the same broker; other platforms and unpadded numbers stay refused
        Yes(RunnerJit.Slot("{\"contract\":\"whimwren.independent-ci.runner-jit-request/1\",\"slot\":\"whimwren-ci-company-linux-01\"}") == "whimwren-ci-company-linux-01", "jit-request-linux");
        Yes((string)RunnerJit.Body("whimwren-ci-company-linux-01", "X", "Y", new string('f', 64), DateTime.UtcNow, sign)["slot"] == "whimwren-ci-company-linux-01", "jit-body-linux");
        Refused(() => RunnerJit.Slot("{\"contract\":\"whimwren.independent-ci.runner-jit-request/1\",\"slot\":\"whimwren-ci-company-mac-01\"}"), "RUNNER_JIT_REQUEST_REFUSED", "jit-request-mac");
        Refused(() => RunnerJit.Slot("{\"contract\":\"whimwren.independent-ci.runner-jit-request/1\",\"slot\":\"whimwren-ci-company-linux-1\"}"), "RUNNER_JIT_REQUEST_REFUSED", "jit-request-linux-unpadded");
        Refused(() => RunnerJit.Body("whimwren-ci-company-mac-01", "X", "Y", "f", DateTime.UtcNow, sign), "RUNNER_JIT_REQUEST_REFUSED", "jit-body-mac");
    }

    public static int Main(string[] args)
    {
        if (args.Length==2 && args[0]=="--runner-jit-sample") { Console.WriteLine(RunnerJitSample(args[1])); return 0; }
        // efe16194 T8: the C# reason of the hold-after-install for each version (null: not this node's own hold, refused as before).
        if (args.Length>=1 && args[0]=="--install-hold-reason") {
            var reason=typeof(FleetPull).GetMethod("InstallHoldReason",BindingFlags.Static|BindingFlags.NonPublic);
            if (reason==null) { Console.WriteLine("\"INSTALL_HOLD_REASON_MISSING\""); return 0; }
            var reasons=new List<string>();
            for (int i=1;i<args.Length;i++) reasons.Add((string)reason.Invoke(null,new object[]{args[i]}));
            Console.WriteLine(new JavaScriptSerializer().Serialize(reasons));
            return 0;
        }
        // 281ec901 T8: whether FleetPull.OwnInstallHold(root) counts the pause in this resident root as the node's own (a hold-after-install, or the
        // upgrader's pause of an operation that is the current ROLLBACK_FAILED: the reinstall deletes it with the resident).
        if (args.Length==2 && args[0]=="--own-install-hold") {
            var own=typeof(FleetPull).GetMethod("OwnInstallHold",BindingFlags.Static|BindingFlags.NonPublic);
            Console.WriteLine(own==null ? "\"OWN_INSTALL_HOLD_MISSING\"" : ((bool)own.Invoke(null,new object[]{args[1]}) ? "true" : "false"));
            return 0;
        }
        // 25282558：节点安装事实一轮（once）或连起两轮（twice：第二轮须结束第一轮还没完的采集）。fixture 用普通读代替受保护读。
        if (args.Length==6 && args[0]=="--fleet-facts-fixture") {
            var facts=typeof(SwapBroker).Assembly.GetType("FleetFacts");
            var start=facts==null ? null : facts.GetMethod("Start",BindingFlags.Static|BindingFlags.NonPublic);
            if (start==null) { Console.WriteLine("{\"code\":\"FLEET_FACTS_MISSING\"}"); return 0; }
            Func<string,string> read=File.ReadAllText;
            Func<System.Threading.Thread> round=()=>(System.Threading.Thread)start.Invoke(null,new object[]{args[1],args[2],args[3],args[4],read});
            bool threw=false; System.Threading.Thread first=null, second=null; bool ended=false;
            try {
                first=round();
                if (args[5]=="twice" && first!=null) {
                    // 子进程在 Start 返回前已进作业对象：第二轮关掉作业就结束它，回收线程随之退出（不设等待时限，入口兜底）。
                    second=round();
                    first.Join(); ended=true;
                } else if (first!=null) first.Join();
            } catch { threw=true; }
            Console.WriteLine(new JavaScriptSerializer().Serialize(new Dictionary<string,object>{
                {"started",first!=null},{"threw",threw},{"previousEnded",ended},{"secondStarted",second!=null}}));
            return 0;
        }
        if (args.Length==2 && args[0]=="--fleet-lock-json-fixture") {
            FleetLockCases(File.ReadAllText(args[1]));
            return 0;
        }
        if (args.Length==2 && args[0]=="--fleet-request-shape-fixture") {
            try {
                Console.WriteLine(FleetPull.Parse(System.Text.Encoding.UTF8.GetBytes(args[1]))==null ? "UNRECOGNIZED" : "PARSED");
            } catch (BrokerRefusal e) { Console.WriteLine(e.Code); }
            return 0;
        }
        if (args.Length==5 && args[0]=="--fleet-package-acl-fixture") {
            string root=Path.GetFullPath(args[1]), package=Path.GetFullPath(args[2]);
            string scratch=Path.GetFullPath(Path.GetTempPath()).TrimEnd('\\')+"\\";
            if (!root.StartsWith(scratch,StringComparison.OrdinalIgnoreCase) ||
                !package.StartsWith(root.TrimEnd('\\')+"\\",StringComparison.OrdinalIgnoreCase)) return 2;
            foreach (string packagePath in new[]{package,Path.GetDirectoryName(package)}) {
                foreach (string sid in new[]{args[3],args[4]}) {
                    foreach (uint right in new uint[]{2,4,16,64,256,65536,262144,524288})
                        Yes(!Access(packagePath,sid,right),"fleet-package-directory-write-denied: "+sid+" "+packagePath+" "+right);
                }
            }
            Console.WriteLine("D2 ACL: package and parent deny writes by resident and companion");
            return 0;
        }
        if (args.Length==4 && args[0]=="--fleet-acl-fixture") {
            var root=Path.GetFullPath(args[1]);
            if (!root.StartsWith(Path.GetFullPath(Path.GetTempPath()).TrimEnd('\\')+"\\",StringComparison.OrdinalIgnoreCase)) return 2;
            var resident=args[2];var companion=args[3];
            Yes(Access(Path.Combine(root,"work"),resident,2) && !Access(Path.Combine(root,"work"),companion,2),"only-resident-writes-work");
            Yes(Access(Path.Combine(root,"bundles"),companion,2) && Access(Path.Combine(root,"bundles"),resident,1),"companion-writes-resident-reads-bundles");
            Yes(Access(Path.Combine(root,"broker","requests"),resident,2) && !Access(Path.Combine(root,"broker","requests"),companion,2),"companion-broker-write-denied");
            Yes(!Access(Path.Combine(root,"upgrade","inbox"),resident,2) && !Access(Path.Combine(root,"upgrade","inbox"),companion,2),"companion-and-resident-upgrade-inbox-write-denied");
            Yes(Access(Path.Combine(root,"install"),resident,1) && Access(Path.Combine(root,"upgrade"),resident,1),"resident-reads-no-request-inputs");
            Console.WriteLine("D2 ACL: "+n+" AuthzAccessCheck cases");
            return 0;
        }
        if ((args.Length==6 || args.Length==7) && args[0]=="--fleet-pull-fixture") {
            string root=Path.GetFullPath(args[1]), scratch=Path.GetFullPath(Path.GetTempPath()).TrimEnd('\\')+"\\";
            if (!root.StartsWith(scratch,StringComparison.OrdinalIgnoreCase) || !Renewal.Id(args[2])) return 2;
            // .NET Framework uses Console.InputEncoding for the child stdin writer.
            // Reproduce the UTF-8 BOM regardless of the host's console code page.
            typeof(Console).GetField("_inputEncoding", BindingFlags.NonPublic | BindingFlags.Static)
                .SetValue(null, Encoding.UTF8);
            Yes(Console.InputEncoding.GetPreamble().Length == 3, "fleet-child-stdin-utf8-bom");
            var requestBytes=File.ReadAllBytes(Path.Combine(root,"broker","requests",args[2]+".json"));
            var payload=FleetPull.Parse(requestBytes);
            var grant=Renewal.Str(payload,"grantId");
            var taken=Path.Combine(root,"broker","responses",args[2]+".taken");
            if (File.Exists(taken)) {
                Console.WriteLine(Renewal.Json(FleetPull.Interrupted(root,args[2],requestBytes,"BROKER_REQUEST_INTERRUPTED_NOT_REPEATED")));
                return 0;
            }
            File.WriteAllBytes(taken,new byte[]{1});
            Dictionary<string,object> answer;
            try {
                var initial=Path.Combine(root,"broker","renew-ci.json");
                var latest=Path.Combine(root,"broker","renew-ci-recheck.fixture.json");
                int reads=0;
                Func<Renewal.Connection> probe=()=> {
                    var v=Renewal.Object(File.ReadAllText(reads++>0 && File.Exists(latest) ? latest : initial));
                    return new Renewal.Connection { OnDuty=(bool)v["onDuty"], FleetTarget=v["fleetTarget"] as Dictionary<string,object>,
                        Node="11111111-0000-4000-8000-000000000001",Binding="11111111-0000-4000-8000-000000000002",
                        Generation=1,Expires=DateTime.Parse(args[5]).ToUniversalTime().AddDays(1) };
                };
                var now=DateTime.Parse(args[5]).ToUniversalTime().AddMilliseconds(1);
                Func<string,string,Dictionary<string,object>> assemble=(run,script)=>
                    FleetPull.Assemble(root,run,args.Length==7?args[6]:script,args[4],null,scratch);
                var delivery=Path.Combine(root,"fleet-delivery");
                answer=FleetPull.IsReinstall(payload)
                    ? FleetPull.PublishReinstall(root,args[2],payload,probe,()=>now,assemble,null,
                        "S-1-5-21-1-2-3-2001",delivery,ReinstallTaskFixture(delivery))
                    : FleetPull.Submit(root,args[2],args[3],probe,payload,()=>now,assemble, null, (operation,targetGrant) => {
                        var receipt=Renewal.Object(File.ReadAllText(Path.Combine(root,"broker","delist.fixture.json")));
                        Yes(Renewal.Str(receipt,"grant_id")==targetGrant,"摘牌回执绑定目标包");
                        return new Renewal.Connection { OnDuty=false, FleetTarget=receipt };
                    });
            } catch (BrokerRefusal e) { answer=FleetPull.Answer(root,args[2],grant,e.Code,null); }
            catch (Exception e) { Console.Error.WriteLine(e); answer=FleetPull.Answer(root,args[2],grant,"FLEET_BROKER_UNCONFIRMED",null); }
            Console.WriteLine(Renewal.Json(answer));
            return 0;
        }
        if (args.Length==5 && args[0]=="--fleet-probe-cycle-fixture") {
            string root=Path.GetFullPath(args[1]), scratch=Path.GetFullPath(Path.GetTempPath()).TrimEnd('\\')+"\\";
            if (!root.StartsWith(scratch,StringComparison.OrdinalIgnoreCase)) return 2;
            typeof(Console).GetField("_inputEncoding", BindingFlags.NonPublic | BindingFlags.Static)
                .SetValue(null, Encoding.UTF8);
            var now=DateTime.Parse(args[2]).ToUniversalTime().AddMilliseconds(1);
            string releaseBase=args[4]; // d81efffe: test-only Release override, injected only with WHIMWREN_UNDER_TEST (and the old CLUED_UNDER_TEST)
            var initial=Path.Combine(root,"broker","renew-ci.json");
            var latest=Path.Combine(root,"broker","renew-ci-recheck.fixture.json");
            int reads=0;
            Func<Renewal.Connection> probe=()=> {
                var v=Renewal.Object(File.ReadAllText(reads++>0 && File.Exists(latest) ? latest : initial));
                return new Renewal.Connection { OnDuty=(bool)v["onDuty"], FleetTarget=v["fleetTarget"] as Dictionary<string,object>,
                    Node="11111111-0000-4000-8000-000000000001",Binding="11111111-0000-4000-8000-000000000002",
                    Generation=1,Expires=now.AddDays(1) };
            };
            var json=File.ReadAllText(initial);
            var delivery=Path.Combine(root,"fleet-delivery");
            Func<string,string,Dictionary<string,object>> assemble=(run,script)=>
                FleetPull.Assemble(root,run,script,args[3],null,scratch,releaseBase);
            FleetPull.AfterCiProbe(root,json,probe(),probe,()=>now,assemble,null,
                "S-1-5-21-1-2-3-2001",delivery,ReinstallTaskFixture(delivery));
            Console.WriteLine("OK");
            return 0;
        }
        if (args.Length==4 && args[0]=="--fleet-reinstall-fixture") {
            var scratch=Path.GetFullPath(Path.GetTempPath()).TrimEnd('\\')+"\\";
            var root=Path.GetFullPath(args[1]);
            if (!root.StartsWith(scratch,StringComparison.OrdinalIgnoreCase)) return 2;
            var now=DateTime.Parse(args[2]).ToUniversalTime();
            var delivery=Path.Combine(root,"fleet-delivery");
            var pending=Renewal.Object(File.ReadAllText(Path.Combine(delivery,"pending.json")));
            var operation=Path.Combine(delivery,Renewal.Str(pending,"requestSha256"),Renewal.Str(pending,"operationId"));
            FleetPull.LaunchRequest launch=null;
            try {
                switch (args[3]) {
                    case "launch":
                        launch=FleetPull.ReadReinstallLaunch(delivery,now);
                        if (launch==null) { Console.WriteLine("NO_REQUEST"); return 0; }
                        var reads=0;
                        FleetPull.AuthorizeReinstallLaunch(root,launch,()=> {
                            var v=Renewal.Object(File.ReadAllText(Path.Combine(root,"broker",
                                reads++==0?"renew-ci.json":"renew-ci-recheck.fixture.json")));
                            return new Renewal.Connection { Node=Renewal.Str(v,"nodeId"),Binding=Renewal.Str(v,"bindingId"),
                                Generation=Renewal.Number(v,"bindingGeneration"), Expires=now.AddMinutes(5),
                                OnDuty=(bool)v["onDuty"],FleetTarget=v["fleetTarget"] as Dictionary<string,object> };
                        },()=>true,()=>now,null,"S-1-5-21-1-2-3-3001",ReinstallTaskFixture(delivery));
                        break;
                    case "recover":
                        FleetPull.RestoreReinstallResult(Path.Combine(operation,"result.json"),pending,
                            Renewal.Object(File.ReadAllText(Path.Combine(root,"journal.fixture.json"))),
                            Renewal.Object(File.ReadAllText(Path.Combine(root,"upgrade","current.json"))),now);
                        break;
                    case "sweep":
                        FleetPull.SweepDeliveredAssets(now,delivery,Path.Combine(root,"journal.fixture.json"),true);
                        break;
                    default: return 2;
                }
                Console.WriteLine("OK");
            } catch (BrokerRefusal e) {
                // 7ff9b7b6 T3：同 StartReinstallLaunch 一样把拒绝写进 launch-response.json，并把全部不符项打到 stderr。
                Console.WriteLine(e.Code);
                Console.Error.WriteLine("problems:"+string.Join(",",e.Reasons ?? new[]{e.Code}));
                if (launch!=null) FleetPull.RefuseReinstallLaunch(launch,e.Code,e.Reasons);
            }
            return 0;
        }
        string dir = Path.Combine(Path.GetTempPath(), "whimwren-broker-pure-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            ProfileConfigCases();
            InstallHoldLaunchCases(dir);
            RenewedDeliveryLaunchCases(dir);
            FleetClearanceCases();
            var stageCaps=(long[])typeof(SwapBroker).GetField("StageMilliseconds",System.Reflection.BindingFlags.Static|System.Reflection.BindingFlags.NonPublic).GetValue(null);
            Yes(stageCaps.Length==12&&stageCaps[10]==60000,"C2-probe-cap");
            Yes(stageCaps[11]==300000&&SwapBroker.RuntimeStageValid(12)&&!SwapBroker.RuntimeStageValid(13)&&!SwapBroker.RuntimeStageValid(0),"revocation-maintenance-cap-and-range");
            // Stage 9 is a reserved number (the hosted relay, removed): no cap, never runnable; its neighbours keep their numbers.
            Yes(stageCaps[8]==0&&!SwapBroker.RuntimeStageValid(9)&&SwapBroker.RuntimeStageValid(8)&&SwapBroker.RuntimeStageValid(10),"stage-9-reserved");
            Yes(string.Join(",",Array.ConvertAll(stageCaps,x=>x.ToString()))=="900000,2700000,900000,1800000,900000,600000,900000,2700000,0,300000,60000,300000","existing-caps-unchanged");
            Yes(string.Join(",",Array.ConvertAll(StopRequest.AbortableStages,x=>x.ToString()))=="2,4,6","abortable-stages-unchanged");
            string ok = Path.Combine(dir, "ok.json"), big = Path.Combine(dir, "big.json"), empty = Path.Combine(dir, "empty.json");
            File.WriteAllBytes(ok, new byte[4096]); File.WriteAllBytes(big, new byte[4097]); File.WriteAllBytes(empty, new byte[0]);
            Yes(SwapBroker.ReadBounded(ok).Length == 4096, "bounded-at-limit");
            Refused(() => SwapBroker.ReadBounded(big), "BROKER_REQUEST_SIZE", "over-limit-before-read");
            Refused(() => SwapBroker.ReadBounded(empty), "BROKER_REQUEST_SIZE", "empty");
            // A huge file is refused from its length alone: nothing near its size is ever allocated.
            string huge = Path.Combine(dir, "huge.json");
            using (var f = new FileStream(huge, FileMode.CreateNew)) f.SetLength(512L * 1024 * 1024);
            Refused(() => SwapBroker.ReadBounded(huge), "BROKER_REQUEST_SIZE", "huge");
            // MAJOR-1: the token check (pure part and a real read of this test process's token)
            var mine = BrokerTokenPrivileges.Current();
            Yes(Array.IndexOf(mine, "SeChangeNotifyPrivilege") >= 0, "token-read");
            Yes(BrokerTokenPrivileges.Disallowed(new[] { "SeChangeNotifyPrivilege" }, ResidentServiceHost.AllowedPrivileges).Length == 0, "resident-minimal");
            Yes(string.Join(",", BrokerTokenPrivileges.Disallowed(new[] { "SeImpersonatePrivilege", "SeChangeNotifyPrivilege", "SeCreateGlobalPrivilege" }, ResidentServiceHost.AllowedPrivileges)) == "SeCreateGlobalPrivilege,SeImpersonatePrivilege", "resident-extra");
            Yes(BrokerTokenPrivileges.Disallowed(new[] { "SeChangeNotifyPrivilege", "SeCreateGlobalPrivilege" }, SwapBroker.AllowedPrivileges).Length == 0, "broker-minimal");
            Yes(string.Join(",", BrokerTokenPrivileges.Disallowed(new[] { "SeTcbPrivilege", "SeDebugPrivilege", "SeChangeNotifyPrivilege" }, SwapBroker.AllowedPrivileges)) == "SeDebugPrivilege,SeTcbPrivilege", "broker-extra");
            Yes(ResidentTokenPrivileges.Json(new[] { "SeChangeNotifyPrivilege" }, 7) == "{\"contract\":\"whimwren.independent-ci.service-token-privileges/1\",\"pid\":7,\"privileges\":[\"SeChangeNotifyPrivilege\"]}", "token-json");
            // Owner abort (DESIGN §6.5): a stop request is honoured only for exactly this swap and a scanner-issuer stage.
            string id = "0a1b2c3d-0000-4000-8000-000000000001", nonce = new string('a', 32), config = new string('c', 64);
            Func<string, byte[]> utf8 = t => System.Text.Encoding.UTF8.GetBytes(t);
            Func<string, int, string, string, string> stop = (rid, st, nn, cf) => "{\"contract\":\"" + StopRequest.Contract + "\",\"requestId\":\"" + rid + "\",\"nonce\":\"" + nn + "\",\"stage\":" + st + ",\"configSha256\":\"" + cf + "\"}";
            StopRequest.Validate(utf8(stop(id, 2, nonce, config)), id, nonce, 2, config); n++;
            Refused(() => StopRequest.Validate(utf8(stop(id, 2, nonce, config)), "0a1b2c3d-0000-4000-8000-000000000002", nonce, 2, config), "BROKER_STOP_NOT_THIS_SWAP", "stop-other-request");
            Refused(() => StopRequest.Validate(utf8(stop(id, 2, new string('b', 32), config)), id, nonce, 2, config), "BROKER_STOP_NOT_THIS_SWAP", "stop-other-nonce");
            Refused(() => StopRequest.Validate(utf8(stop(id, 4, nonce, config)), id, nonce, 2, config), "BROKER_STOP_NOT_THIS_SWAP", "stop-other-stage");
            Refused(() => StopRequest.Validate(utf8(stop(id, 2, nonce, new string('d', 64))), id, nonce, 2, config), "BROKER_STOP_NOT_THIS_SWAP", "stop-other-config");
            Refused(() => StopRequest.Validate(utf8(stop(id, 3, nonce, config)), id, nonce, 3, config), "BROKER_STOP_STAGE_NOT_ABORTABLE", "stop-publisher-stage");
            Refused(() => StopRequest.Validate(utf8(stop(id, 8, nonce, config)), id, nonce, 8, config), "BROKER_STOP_STAGE_NOT_ABORTABLE", "stop-control-stage");
            Refused(() => StopRequest.Validate(utf8(stop(id, 11, nonce, config)), id, nonce, 11, config), "BROKER_STOP_STAGE_NOT_ABORTABLE", "stop-role-probe-stage");
            Refused(() => StopRequest.Validate(utf8(stop(id, 12, nonce, config)), id, nonce, 12, config), "BROKER_STOP_STAGE_NOT_ABORTABLE", "stop-revocation-stage");
            Refused(() => StopRequest.Validate(utf8(stop(id, 13, nonce, config)), id, nonce, 13, config), "BROKER_STOP_STAGE_NOT_ABORTABLE", "stop-stage-13-gone");
            Refused(() => StopRequest.Validate(utf8(stop(id, 2, nonce, config).Replace("}", ",\"extra\":1}")), id, nonce, 2, config), "BROKER_STOP_SHAPE", "stop-extra-key");
            Refused(() => StopRequest.Validate(utf8(stop(id, 2, nonce, config).Replace(StopRequest.Contract, "whimwren.independent-ci.swap-broker-stop/2")), id, nonce, 2, config), "BROKER_STOP_SHAPE", "stop-contract");
            Refused(() => StopRequest.Validate(utf8("{\"contract\":"), id, nonce, 2, config), "BROKER_STOP_SHAPE", "stop-torn");
            // The one-second decision of TryOwnerStop: 2 START_PENDING, 4 RUNNING, 3 STOP_PENDING, 1 STOPPED.
            Yes(StopRequest.Decide(4, 77, 77, 4.9) == null, "decide-grace");
            Yes(StopRequest.Decide(2, 0, 77, 60) == null, "decide-start-pending");
            Yes(StopRequest.Decide(4, 77, 77, 5) == "SEND", "decide-send");
            Yes(StopRequest.Decide(4, 78, 77, 60) == "BROKER_STOP_NOT_THIS_HELPER", "decide-other-pid");
            Yes(StopRequest.Decide(4, 0, 0, 60) == "BROKER_STOP_NOT_THIS_HELPER", "decide-no-pid");
            Yes(StopRequest.Decide(3, 77, 77, 60) == "HELPER_ALREADY_STOPPING", "decide-stop-pending");
            Yes(StopRequest.Decide(1, 0, 77, 60) == "HELPER_ALREADY_STOPPING", "decide-stopped");
            Yes(StopRequest.Decide(7, 77, 77, 60) == "BROKER_STOP_NOT_THIS_HELPER", "decide-paused");
            FleetDelistCarriesServerReasons();
            BackgroundProbeWaitsForBusyHolder();
            RunnerJitCases();
            PeerRequestOver256KiB();
            // B7-4b gamma-a (PLAN-489152fa-B7-4b section 3.1): one name rule per brand. The machine names are written once, as the
            // Whimwren name; NodeName derives the old name for brand "clued" and leaves it for "whimwren"; the running program's
            // brand is read from where it sits (this scratch directory: "clued").
            var brandRule = typeof(SwapBroker).GetMethod("NodeName", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
            Yes(brandRule != null, "brand-name-rule-present");
            if (brandRule != null)
            {
                Func<string, string, string> N = (nm, b) => (string)brandRule.Invoke(null, new object[] { nm, b });
                foreach (string nm in new[] { "WhimwrenCISwapBroker", "WhimwrenCompanionSupervisor.exe", "WhimwrenIndependentCI", "Whimwren", @"C:\ProgramData\WhimwrenIndependentCI\resident" })
                {
                    Yes(N(nm, "whimwren") == nm, "brand-whimwren-keeps:" + nm);
                    Yes(N(nm, "clued") == nm.Replace("Whimwren", "Clued"), "brand-whimwren-derives:" + nm);
                }
                string running = N("WhimwrenCISwapBroker", null);
                Yes(running == "WhimwrenCISwapBroker" || running == "CluedCISwapBroker", "running-brand-is-one-of-the-two:" + running);
            }
            Console.WriteLine("{\"status\":\"BROKER_PURE_PASS\",\"assertions\":" + n + "}");
            return 0;
        }
        catch (Exception e) { Console.WriteLine("{\"status\":\"BROKER_PURE_FAIL\",\"message\":\"" + e.Message.Replace("\"", "'") + "\"}"); return 1; }
        finally { try { Directory.Delete(dir, true); } catch { } }
    }
}
