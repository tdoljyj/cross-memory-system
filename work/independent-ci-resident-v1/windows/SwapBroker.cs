// WhimwrenCISwapBroker (DESIGN S1, §8.2). LocalSystem service, installed and pinned once by the Owner's
// elevated install. It is the only principal that changes the runner service's configuration, and it
// does exactly one thing: point the runner at the ONE installed generic helper (Source v2 S12), start it
// once with (nonce, configSha256), wait for it to stop, and point it back at the original binary. It
// never changes the account (always .\whimwren-control), start type, dependencies or DACL. The one stop it sends to the runner is the Owner
// abort of DESIGN §6.5: a single SERVICE_CONTROL_STOP to the runner while it runs the helper of the swap in
// flight, asked for by a stop request bound to exactly that swap (StopRequest); the helper handles it on its
// own (STOP_REQUESTED: it drains the job object it created), and the swap then ends as usual.
//
// Compiled at install together with the installed Source v2 files ResidentScmV2.cs (the reviewed v1
// FixedScm checks: full stable snapshot, mutation mutex, binary-only change, one start, independent PID
// observation) and ScmPidHandshakeV2.cs (the PID ACK event, owner SYSTEM).
//
// The resident executor (NT SERVICE\WhimwrenCIResident) talks to it through two directories:
//   broker\requests\<uuid>.json   writable by the resident SID only
//   broker\responses\<uuid>.json  writable by the broker only (plus <uuid>.taken claim markers)
//   broker\requests\<uuid>.stop   Owner abort: stop request of the swap <uuid>, written by the resident
//   broker\responses\<uuid>.stop.json  the broker's receipt of that stop request (create-only)
// Fleet assembly runs in its own job, inside broker\fleet-pull, after a signed target probe.
// Every request is executed at most once, also across crashes and reboots: a request that predates this
// broker process, or one whose claim marker exists without an answer, is answered and never executed.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.ServiceProcess;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Collections.Generic;
using System.Linq;
using System.Web.Script.Serialization;

public sealed class SwapBroker : ServiceBase
{
    // B7-4b (PLAN-489152fa-B7-4b section 3.1): machine names are written once, as the Whimwren name; the brand is read from
    // the root this program runs in and the old name is derived. One copy per file, held identical by whimwren-node-rename.test.mjs.
    static string NodeName(string name, string brand = null) {
      if (brand == null) brand = (AppDomain.CurrentDomain.BaseDirectory ?? string.Empty).IndexOf("\\WhimwrenIndependentCI\\", StringComparison.OrdinalIgnoreCase) >= 0 ? "whimwren" : "clued";
      if (brand == "whimwren") return name;
      return name.Replace("WHIMWREN", "CLUED").Replace("Whimwren", "Clued").Replace("whimwren", "clued");
    }
    const string RequestContract = "clued.independent-ci.swap-broker-request/2";
    const string ResponseContract = "clued.independent-ci.swap-broker-response/2";
    // C1 config /3 pins the full public node profile and original acceptance bytes.
    // Node identity never adds a mutex or runner-DACL manager (SYSTEM/Administrators only).
    const string ConfigContract = "whimwren.independent-ci.swap-broker-config/3";
    const int MaxRequestBytes = 4096;
    // Review MAJOR-1: LocalSystem cannot be made unprivileged by DACLs (its SID keeps every SY grant), but its
    // token privileges can be cut to these (`sc privs WhimwrenCISwapBroker SeChangeNotifyPrivilege/SeCreateGlobalPrivilege`):
    // no SeTcb, SeDebug, SeImpersonate, SeAssignPrimaryToken, SeBackup, SeRestore, SeTakeOwnership or SeLoadDriver.
    // The broker only needs DACL-granted SCM access and its own files.
    public static readonly string[] AllowedPrivileges = { "SeChangeNotifyPrivilege", "SeCreateGlobalPrivilege" };
    // Stage caps (Source v2 resident-v2/layout.mjs STAGES_V2) + 180 s margin bound every deadline: stages 1-8 and the
    // maintenance stages 10-12. Stage 9 is a reserved number (the hosted relay, removed; DESIGN §76): cap 0, never runnable.
    static readonly long[] StageMilliseconds = { 900000, 2700000, 900000, 1800000, 900000, 600000, 900000, 2700000, 0, 300000, 60000, 300000 };
    public static bool RuntimeStageValid(int stage) { return stage >= 1 && stage <= StageMilliseconds.Length && StageMilliseconds[stage - 1] > 0; }
    static readonly Regex Hex32 = new Regex("^[0-9a-f]{32}$"), Hex64 = new Regex("^[0-9a-f]{64}$"), Uuid = new Regex("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$");
    static readonly Regex Iso = new Regex(@"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,7})?Z$");
    readonly string root, configSha, profileSha;
    readonly NodeProfilePublicFileV2 heldConfig;
    readonly NodeProfileLeaseV2 heldProfile;
    readonly BrokerConfig installedConfig;
    Thread worker; volatile bool stopping; DateTime startedAt;
    readonly ManualResetEvent stopped=new ManualResetEvent(false);

    SwapBroker(string[] a)
    {
        ServiceName = NodeName("WhimwrenCISwapBroker"); CanStop = true;
        if (a.Length != 3 || !NodeProfileV2.Hash(a[1]) || !NodeProfileV2.Hash(a[2])) throw new ArgumentException("ROOT CONFIG_SHA256 NODE_PROFILE_SHA256");
        NodeProfileV2.RequireRoot(a[0]);root = NodeProfileV2.FixedResidentRoot; configSha = a[1];profileSha=a[2];
        // Bootstrap before dispatcher, token record, restore, mutex, identity or SCM access.
        // These two stable read leases live for the broker process, never one request only.
        heldConfig=NodeProfileV2.ReadBrokerConfig(root,configSha);
        try{
            installedConfig=ParseConfig(heldConfig.Raw,profileSha);
            heldProfile=NodeProfileV2.LoadAccepted(root,installedConfig.AcceptanceSha256,profileSha);
            if(heldProfile.Profile.CanonicalJson!=installedConfig.Node.CanonicalJson)throw new BrokerRefusal("BROKER_CONFIG_CHANGED");
        }catch{if(heldProfile!=null)heldProfile.Dispose();heldConfig.Dispose();throw;}
    }

    protected override void OnStart(string[] _)
    {
        var privileges = BrokerTokenPrivileges.Current();
        WritePublicRecord(Path.Combine(root, "broker", "token.json"), BrokerTokenPrivileges.Json(privileges, System.Diagnostics.Process.GetCurrentProcess().Id));
        if (BrokerTokenPrivileges.Disallowed(privileges, AllowedPrivileges).Length > 0) throw new InvalidOperationException("BROKER_TOKEN_PRIVILEGES_NOT_MINIMAL");
        new Thread(delegate() {
            DateTime nextProbe=DateTime.MinValue;
            while(!stopping) {
                var observation=RenewalKey.SelfCheck(() => {
                    using(var id=System.Security.Principal.WindowsIdentity.GetCurrent()) return id.User.Value;
                }, () => RenewalGateway.ActiveReceipt(root));
                try { WritePublicRecord(Path.Combine(root,"broker","renew-key.json"),Renewal.Json(observation)); } catch(Exception) { }
                if(observation["provider"]!=null && DateTime.UtcNow>=nextProbe && AcquireProbe(ref renewalBusy,stopped)) {
                    try {
                        foreach(string kind in new[]{"ci","upgrade"}) ObserveConnection(kind);
                        nextProbe=DateTime.UtcNow.AddMinutes(9);
                    } finally {Interlocked.Exchange(ref renewalBusy,0);}
                }
                // 节点安装事实：每轮一次，不等它、不抛（FleetFacts）；不受续期钥匙有无约束，坏掉的节点也照报。
                FleetFacts.Start(root,Path.Combine(root,"runtime","node.exe"),Path.GetDirectoryName(FleetPull.LifecycleJournal),
                    Path.GetTempPath(),file => RenewalFiles.ReadProtected(file,262144,false,null,false));
                if(stopped.WaitOne(TimeSpan.FromMinutes(10))) return;
            }
        }) {IsBackground=true}.Start();
        startedAt = DateTime.UtcNow; worker = new Thread(Loop) { IsBackground = false }; worker.Start();
    }

    // Atomic replace of the small token record (the directory is writable by this service only).
    internal static void WritePublicRecord(string path, string json)
    {
        string tmp = path + ".tmp";
        File.WriteAllText(tmp, json + "\n");
        if (File.Exists(path)) File.Replace(tmp, path, null); else File.Move(tmp, path);
    }

    protected override void OnStop() { stopping = true; stopped.Set(); } // finishes the current swap first; never kills

    internal sealed class BrokerConfig { public string OriginalBinary, StableDigest, HelperName, HelperSha256,AcceptanceSha256;public NodeProfileV2 Node; }

    static string Sha(byte[] b) { using (var h = SHA256.Create()) return BitConverter.ToString(h.ComputeHash(b)).Replace("-", "").ToLowerInvariant(); }
    internal static string ShaFile(string path) { using (var s = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read)) using (var h = SHA256.Create()) return BitConverter.ToString(h.ComputeHash(s)).Replace("-", "").ToLowerInvariant(); }

    // Admin-only config, pinned by hash on the broker's own command line (only Administrators can
    // change the service configuration). Read and hashed from the same bytes.
    internal static BrokerConfig ParseConfig(byte[] bytes,string expectedProfileSha256)
    {
        if(bytes==null||bytes.Length==0||bytes.Length>16384||!NodeProfileV2.Hash(expectedProfileSha256))throw new BrokerRefusal("BROKER_CONFIG_CHANGED");
        var v = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(new UTF8Encoding(false,true).GetString(bytes));
        var helper = v != null && v.ContainsKey("helper") ? v["helper"] as Dictionary<string, object> : null;
        if (v == null || v.Count != 7 || !v.ContainsKey("contract") || (v["contract"] as string) != ConfigContract || helper == null || helper.Count != 2
            ||!v.ContainsKey("node")||!v.ContainsKey("nodeProfileSha256")||!v.ContainsKey("acceptanceSha256")||(v["nodeProfileSha256"]as string)!=expectedProfileSha256) throw new BrokerRefusal("BROKER_CONFIG_CHANGED");
        var c = new BrokerConfig { OriginalBinary = v.ContainsKey("originalBinary") ? v["originalBinary"] as string : null, StableDigest = v.ContainsKey("stableDigest") ? v["stableDigest"] as string : null,
            HelperName = helper.ContainsKey("name") ? helper["name"] as string : null, HelperSha256 = helper.ContainsKey("sha256") ? helper["sha256"] as string : null,
            AcceptanceSha256=v["acceptanceSha256"]as string};
        if (c.OriginalBinary != "\"C:\\ProgramData\\WhimwrenControl\\runner\\bin\\RunnerService.exe\"" || !NodeProfileV2.Hash(c.StableDigest)
            || c.HelperName != "controller-formal-generic-v2.exe" || !NodeProfileV2.Hash(c.HelperSha256)||!NodeProfileV2.Hash(c.AcceptanceSha256)) throw new BrokerRefusal("BROKER_CONFIG_CHANGED");
        try{c.Node=NodeProfileV2.FromDictionary(v["node"]as Dictionary<string,object>);if(c.Node.Sha256!=expectedProfileSha256)throw new BrokerRefusal("BROKER_CONFIG_CHANGED");}
        catch(InvalidOperationException){throw new BrokerRefusal("BROKER_CONFIG_CHANGED");}
        return c;
    }
    BrokerConfig LoadConfig(){heldConfig.Revalidate();heldProfile.Revalidate();if(installedConfig.Node.Sha256!=profileSha||NodeProfileV2.Current.Sha256!=profileSha||NodeProfileV2.AcceptanceSha256!=installedConfig.AcceptanceSha256)throw new BrokerRefusal("BROKER_CONFIG_CHANGED");return installedConfig;}

    string HelperBinary(BrokerConfig c) { return "\"" + Path.Combine(root, "helpers", c.HelperName) + "\" --acceptance-sha256 "+c.AcceptanceSha256+" --node-profile-sha256 "+c.Node.Sha256; }

    // M2a (DESIGN 65.3.6): poll constants. Request intake 500 -> 100 ms and stop watch 1000 -> 200 ms cut about 1.2 s from
    // every swap. RestoreStoppedHelper (an SCM session per pass) keeps its old 500 ms cadence so the SCM query rate is unchanged;
    // only the cheap directory listing runs faster. The loop stays one thread; requests are still handled one at a time.
    public const int RequestPollMs = 100, StopPollMs = 200, RestoreIntervalMs = 500;

    void Loop()
    {
        var req = Path.Combine(root, "broker", "requests");
        var res = Path.Combine(root, "broker", "responses");
        var sinceRestore = System.Diagnostics.Stopwatch.StartNew(); bool firstPass = true;
        DateTime nextLaunchPoll=DateTime.MinValue, nextDeliverySweep=DateTime.MinValue;
        while (!stopping)
        {
            if (firstPass || sinceRestore.ElapsedMilliseconds >= RestoreIntervalMs) { firstPass = false; RestoreStoppedHelper(); sinceRestore.Restart(); }
            if (fleetPullRequestId==null && DateTime.UtcNow>=nextLaunchPoll) {
                nextLaunchPoll=DateTime.UtcNow.AddSeconds(1);
                try { StartReinstallLaunch(); } catch { /* Missing or unreadable handoff never launches anything. */ }
                if (fleetPullRequestId==null && DateTime.UtcNow>=nextDeliverySweep) {
                    nextDeliverySweep=DateTime.UtcNow.AddMinutes(15);
                    try { FleetPull.SweepDeliveredAssets(DateTime.UtcNow); } catch { /* Leave unconfirmed copies in place. */ }
                }
            }
            // Review MINOR-2: a transient enumeration failure (sharing violation, a vanished directory) never
            // ends the worker thread; the next pass retries.
            string[] files;
            try { files = Directory.GetFiles(req, "*.json"); } catch (Exception) { Thread.Sleep(2000); continue; }
            foreach (var file in files)
            {
              try
              {
                var id = Path.GetFileNameWithoutExtension(file);
                var outFile = Path.Combine(res, id + ".json");
                if (!Uuid.IsMatch(id) || id==renewalRequestId || id==fleetPullRequestId || File.Exists(outFile)) continue;
                Dictionary<string, object> answer;
                var taken = Path.Combine(res, id + ".taken");
                if (File.Exists(taken)) {
                    try {
                        var bytes = ReadBounded(file);
                        answer = FleetPull.Interrupted(root,id,bytes,"BROKER_REQUEST_INTERRUPTED_NOT_REPEATED")
                            ?? InterruptedRenewal(id,bytes);
                    } catch { answer = null; }
                    if(answer==null) answer = Refused(id,"BROKER_REQUEST_INTERRUPTED_NOT_REPEATED");
                }
                else if (File.GetCreationTimeUtc(file) < startedAt) {
                    try { answer = FleetPull.Interrupted(root,id,ReadBounded(file),"BROKER_REQUEST_PREDATES_START"); }
                    catch { answer = null; }
                    if (answer==null) answer = Refused(id,"BROKER_REQUEST_PREDATES_START");
                }
                else
                {
                    // Create-only, written through to disk, before any effect.
                    using (var t = new FileStream(taken, FileMode.CreateNew, FileAccess.Write, FileShare.None, 1, FileOptions.WriteThrough)) { t.WriteByte(1); t.Flush(true); }
                    try {
                        var bytes=ReadBounded(file);
                        var fleetPull = FleetPull.Parse(bytes);
                        answer = fleetPull == null ? Dispatch(bytes,kind=>StartRenewal(id,kind,outFile),()=>Handle(id,bytes))
                            : StartFleetPull(id, fleetPull, outFile);
                        if(answer==null) continue;
                    }
                    catch (BrokerRefusal r) { answer = Refused(id, r.Code); }
                    catch (Exception) { answer = Refused(id, "BROKER_UNCONFIRMED"); }
                }
                var b = Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(answer));
                using (var f = new FileStream(outFile, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough)) { f.Write(b, 0, b.Length); f.Flush(true); }
              }
              catch (Exception) { /* this request is answered on a later pass, or stays visible to the resident as unanswered */ }
            }
            Thread.Sleep(RequestPollMs);
        }
    }

    // Review MINOR-2: the size bound comes before the read; at most MaxRequestBytes + 1 bytes are ever read.
    public static byte[] ReadBounded(string path)
    {
        using (var s = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 4096, FileOptions.None))
        {
            if (s.Length <= 0 || s.Length > MaxRequestBytes) throw new BrokerRefusal("BROKER_REQUEST_SIZE");
            var buffer = new byte[MaxRequestBytes + 1]; int total = 0, n;
            while ((n = s.Read(buffer, total, buffer.Length - total)) > 0) { total += n; if (total > MaxRequestBytes) throw new BrokerRefusal("BROKER_REQUEST_SIZE"); }
            var bytes = new byte[total]; Array.Copy(buffer, bytes, total); return bytes;
        }
    }

    static Dictionary<string, object> Response(string id)
    {
        return new Dictionary<string, object> { { "contract", ResponseContract }, { "requestId", id }, { "ok", false }, { "code", null }, { "started", false }, { "startCallIssued", false },
            { "helperPid", null }, { "stoppedInTime", false }, { "restored", false }, { "accountUnchanged", false }, { "stableBefore", false }, { "stableAfter", false }, { "configurationConflict", false } };
    }
    // A refusal before any effect: the runner was not touched; restored/stable mean "still original".
    Dictionary<string, object> Refused(string id, string code)
    {
        var r = Response(id); r["code"] = code;
        try { var c = LoadConfig(); bool original = OriginalStopped(c, false); r["restored"] = original; r["accountUnchanged"] = original; r["stableBefore"] = original; r["stableAfter"] = original; }
        catch (Exception) { }
        return r;
    }


    internal static Dictionary<string,object> Dispatch(byte[] bytes,Action<string> schedule,Func<Dictionary<string,object>> swap) {
        string kind=Renewal.MatchKind(bytes);
        if(kind==null) return swap();
        schedule(kind); return null;
    }
    internal static Dictionary<string,object> InterruptedRenewal(string id,byte[] bytes) {
        string kind=Renewal.MatchKind(bytes);
        if(kind==null) return null;
        return new Dictionary<string,object>{{"contract",RenewResponse},{"requestId",id},{"kind",kind},{"code","RENEW_INTERRUPTED"}};
    }
    void ObserveConnection(string kind) {
        string code=null, deliveryCode=null;Renewal.Connection result=null;List<object> deliveryRefusals=null;
        Dictionary<string,object> delivery=null;BrokerConfig config=null; string written=null;
        try {
            config=LoadConfig();
            using(var key=RenewalKey.Open()) {
                var store=new RenewalFiles(root,kind,config.Node.ControllerSid);
                var gateway=RenewalGateway.Open(root,config,kind,key);
                // Only a previously admitted request can leave an intent. After a restart the old
                // token may already be revoked, making a fresh local role probe impossible.
                if(store.Read("intent")!=null)
                    result=gateway.Run(store,null,standbyConfirmation);
                else result=gateway.Probe(Renewal.Digest(Renewal.Token(store.Read("token"))));
                if(kind=="ci") {
                    try { delivery=ObserveFleetDelivery(config,gateway,store,result,out deliveryCode,out deliveryRefusals); } catch { /* Unknown delivery evidence. */ }
                }
            }
        } catch(BrokerRefusal refusal) {code=refusal.Code;}catch {code="RENEW_UNAVAILABLE";}
        try {var json=Renewal.Json(new {
            at=Renewal.Stamp(DateTime.UtcNow),code=code,nodeId=result==null?null:result.Node,
            bindingId=result==null?null:result.Binding,bindingGeneration=result==null?0:result.Generation,expiresAt=result==null?null:Renewal.Stamp(result.Expires),
            renewalWindowOpensAt=result==null?null:result.WindowStamp,onDuty=kind=="ci" && result!=null && result.OnDuty,
            fleetTarget=kind=="ci" && result!=null ? result.FleetTarget : null, delivery=delivery, deliveryCode=deliveryCode,
            deliveryRefusals=deliveryRefusals
        });
            WritePublicRecord(Path.Combine(root,"broker","renew-"+kind+".json"),json);
            written=json;
        } catch {}
        if(kind=="ci") {
            var held=config;
            FleetPull.AfterCiProbe(root,written,result,
                held==null ? null : (Func<Renewal.Connection>)(() => ProbeFleet(held)),() => DateTime.UtcNow,
                (run,script) => FleetPull.Assemble(root,run,script,Path.Combine(root,"runtime","node.exe"),stopped),
                stopped,held==null ? null : held.Node.OwnerSid,null,null, action => {
                    // One publish or launch at a time. The thread waits (bounded) for this observation to
                    // release renewalBusy; a still-busy recheck ends this round without a marker or pending.
                    #pragma warning disable 420 // A volatile field taken by ref for the claim; every other access stays volatile.
                    if (Interlocked.CompareExchange(ref fleetPullRequestId,"self-publish",null)!=null) return false;
                    try {
                        new Thread(delegate() {
                            try {
                                for (int i=0;i<100 && renewalBusy!=0;i++) Thread.Sleep(50);
                                action();
                            } finally { Interlocked.CompareExchange(ref fleetPullRequestId,null,"self-publish"); }
                        }) {IsBackground=true}.Start();
                        return true;
                    } catch { Interlocked.CompareExchange(ref fleetPullRequestId,null,"self-publish"); throw; }
                    #pragma warning restore 420
                });
        }
    }

    // Only bounded booleans and hashes leave the Broker. The protected CI
    // record, token, ACLs and process identities stay on this host.
    Dictionary<string,object> ObserveFleetDelivery(BrokerConfig config, RenewalGateway gateway,
      RenewalFiles store, Renewal.Connection live, out string deliveryCode, out List<object> deliveryRefusals) {
      deliveryCode=null; deliveryRefusals=null;
      if (live == null || live.Expires <= DateTime.UtcNow || store.Read("intent") != null) return null;
      var token = Renewal.Token(store.Read("token"));
      string record = store.Read("record");
      Renewal.ValidateCurrentCi(gateway.Context, live, token, record);
      if (record != null)
        Renewal.Require(Renewal.Str(Renewal.Object(record),"rebindReceiptId")==live.Receipt,"RENEW_CONNECTION_MISMATCH");
      string currentPath = Path.Combine(root,@"upgrade\current.json");
      string currentBytes = RenewalFiles.ReadProtected(currentPath,16384,false,null,false);
      var current = Renewal.Object(currentBytes);
      var receipt = RenewalGateway.ActiveReceipt(root);
      string receiptSha = Renewal.Str(current,"installReceiptSha256");
      Renewal.Require(currentBytes==RenewalFiles.ReadProtected(currentPath,16384,false,null,false),"RENEW_GENERATION_NOT_PINNED");
      string resident = Renewal.Str(current,"residentManifestSha256");
      string exe = Path.Combine(root, @"bin\" + NodeName("WhimwrenCompanionSupervisor.exe"));
      string lockFile = Path.Combine(root,@"bin\companion-supervisor.lock");
      bool supervisor = false;
      try {
        RenewalFiles.CheckParents(exe);
        NodeProfilePublicFileV2.ValidateBootstrapAcl(File.GetAccessControl(exe).GetSecurityDescriptorBinaryForm(),exe);
        var desc = File.GetAccessControl(lockFile).GetSecurityDescriptorBinaryForm();
        NodeProfilePublicFileV2.ValidateBootstrapAcl(desc,lockFile);
        supervisor = (File.GetAttributes(exe)&FileAttributes.ReparsePoint)==0 &&
          (File.GetAttributes(lockFile)&FileAttributes.ReparsePoint)==0 &&
          ShaFile(exe)==Renewal.Str(receipt,"companionSupervisorSha256");
      } catch { /* No qualified supervisor readback. */ }
      var upgrade = ReadFleetUpgradeState();
      return new Dictionary<string,object> {
        {"schemaVersion",1},{"observedAt",Renewal.Stamp(DateTime.UtcNow)},{"nodeId",live.Node},
        {"bindingGeneration",live.Generation},{"installReceiptSha256",receiptSha},
        {"upgradeOrdinal",Renewal.Number(current,"upgradeOrdinal")},
        {"windowsSourceSha256",Renewal.Str(current,"ciSourceManifestSha256")},
        {"supervisorSourceSha256",supervisor ? Renewal.Str(receipt,"companionSupervisorSourceSha256") : null},
        {"acl",true},{"connectionCarry",true},
        {"operations",fleetPullRequestId!=null ? (object)false : upgrade},
        {"processClearance",InspectFleetLocks(config.Node.OwnerSid,config.Node.ControllerSid,resident,receiptSha,out deliveryCode,out deliveryRefusals)}
      };
    }
    bool? ReadFleetUpgradeState() {
      try {
        string raw=RenewalFiles.ReadProtected(Path.Combine(root,@"upgrade\status.json"),262144,false,null,false);
        var status=Renewal.Object(raw);
        object active;
        if (!status.TryGetValue("op",out active)) return null;
        if (active==null) return true;
        string state=Renewal.Str(active as Dictionary<string,object>,"state");
        switch (state) {
          case "WAITING_GRANT": case "WAITING_DRAIN": case "DEFERRED": case "RUNNING": case "ROLLING_BACK": return false;
          case "SUCCEEDED": case "SUCCEEDED_STILL_PAUSED": case "REFUSED": case "GRANT_REJECTED":
          case "GRANT_EXPIRED": case "CANCELLED": case "STALE": case "ROLLED_BACK_PAUSED": return true;
          default: return null;
        }
      } catch { return null; }
    }
    internal static Dictionary<string,object> FleetManifestEntry(string manifest,string relative) {
      return Renewal.List(Renewal.Object(manifest),"files").Cast<Dictionary<string,object>>()
        .Single(row=>Renewal.Str(row,"path")==relative);
    }
    // Every refusing process with the reasons the lock tool gave, so the probe names what failed (def82806).
    internal static bool? EvaluateFleetLockOutput(string output,out string code,out List<object> refusals) {
      code="LOCKS_OUTPUT_REFUSED"; refusals=new List<object>();
      try {
        var readback=Renewal.Object(output);
        if (Renewal.Str(readback,"status")!="OBSERVED" ||
            Renewal.Str(readback,"contract")!="whimwren.independent-ci.rehearsal-file-locks/1" ||
            Renewal.Str(readback,"coverage")!="installed-public-binaries-only" ||
            !object.Equals(readback["secretsEnumerated"],false) || Renewal.Number(readback,"fileCount")<1) return null;
        var external=Renewal.List(readback,"external");
        var unknown=Renewal.List(readback,"unknownProcesses");
        // The shared process clearance (11c4f590): every classified process with its reason; only a row that blocks refuses.
        // A process that merely mentions the product path on its command line is listed with blocks=false and never refuses.
        var clearance=Renewal.List(readback,"clearance");
        if (external==null || unknown==null || clearance==null) return null;
        var seen=new HashSet<string>(StringComparer.Ordinal);
        var blocking=new List<object>();
        foreach (var row in clearance) {
          var fields=row as Dictionary<string,object>;
          object blocks;
          if (fields==null || !fields.TryGetValue("blocks",out blocks) || !(blocks is bool)) return null;
          if ((bool)blocks) blocking.Add(row);
        }
        foreach (var list in new[]{external,unknown,blocking}) {
          foreach (var row in list) {
            var fields=row as Dictionary<string,object>;
            var refusal=new Dictionary<string,object>();
            if (fields==null) refusal["pid"]=row;
            else foreach (var name in new[]{"pid","startedFileTime","image","ownerSid","reasons","reason"}) {
              object value; if (fields.TryGetValue(name,out value)) refusal[name]=value;
            }
            object pid; refusal.TryGetValue("pid",out pid);
            if (seen.Add(Convert.ToString(pid,System.Globalization.CultureInfo.InvariantCulture))) refusals.Add(refusal);
          }
        }
        if (external.Count!=0) { code="LOCKS_EXTERNAL"; return false; }
        if (unknown.Count!=0 || blocking.Count!=0) { code="LOCKS_UNKNOWN_PROCESS"; return false; }
        code=null;
        return true;
      } catch { refusals=new List<object>(); return null; }
    }
    bool? InspectFleetLocks(string ownerSid,string controllerSid,string resident,string receiptSha,out string code,out List<object> refusals) {
      refusals=new List<object>();
      try {
        string manifest=RenewalFiles.ReadProtected(Path.Combine(root,@"config\resident-installed-manifest.json"),262144,false,null,false);
        if (Renewal.Digest(manifest)!=resident) { code="LOCKS_MANIFEST_CHANGED"; return null; }
        var entry=FleetManifestEntry(manifest,"windows/fleet-file-locks.ps1");
        var script=Path.Combine(root,"resident",resident,@"windows\fleet-file-locks.ps1");
        var raw=RenewalFiles.ReadProtected(script,262144,false,null,false);
        if (Renewal.Digest(raw)!=Renewal.Str(entry,"sha256")) { code="LOCKS_SCRIPT_CHANGED"; return null; }
        var psi=new System.Diagnostics.ProcessStartInfo(@"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
          "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \""+script+"\" -Root \""+root+
          "\" -ExpectedInstallReceiptSha256 "+receiptSha+" -CompanionSid "+ownerSid+
          (Regex.IsMatch(controllerSid ?? "",@"^S-1-5-21-\d+-\d+-\d+-\d+$") ? " -ControllerSid "+controllerSid : ""));
        psi.UseShellExecute=false; psi.CreateNoWindow=true;
        psi.RedirectStandardOutput=true; psi.RedirectStandardError=true;
        using (var child=System.Diagnostics.Process.Start(psi)) {
          var output=child.StandardOutput.ReadToEndAsync();
          var error=child.StandardError.ReadToEndAsync();
          if (!child.WaitForExit(30000)) { child.Kill(); code="LOCKS_TIMEOUT"; return null; }
          if (child.ExitCode!=0) { code="LOCKS_EXIT_NONZERO"; return null; }
          if (!output.Wait(1000) || !error.Wait(1000) || output.Result.Length>262144) {
            code="LOCKS_OUTPUT_REFUSED"; return null;
          }
          return EvaluateFleetLockOutput(output.Result,out code,out refusals);
        }
      } catch { code="LOCKS_FAILED"; return null; }
    }

    // 后台探询抢 renewalBusy 的唯一入口。
    internal static bool AcquireProbe(ref int busy, WaitHandle stopped) {
        // 撞忙就等持有者放开：跳过一轮会让观察超过节点侧 15 分钟有效期，自拉停一段。
        while(Interlocked.CompareExchange(ref busy,1,0)!=0) if(stopped.WaitOne(RequestPollMs)) return false;
        return true;
    }
    int renewalBusy;
    readonly Renewal.StandbyConfirmation standbyConfirmation = new Renewal.StandbyConfirmation();
    volatile string renewalRequestId;
    volatile string fleetPullRequestId;
    void StartReinstallLaunch() {
        const string polling="launch-poll";
        #pragma warning disable 420 // A volatile field taken by ref for the claim; every other access stays volatile.
        if (Interlocked.CompareExchange(ref fleetPullRequestId,polling,null)!=null) return;
        FleetPull.LaunchRequest request;
        try { request=FleetPull.ReadReinstallLaunch(); }
        catch { Interlocked.CompareExchange(ref fleetPullRequestId,null,polling); throw; }
        if (request==null) { Interlocked.CompareExchange(ref fleetPullRequestId,null,polling); return; }
        string owner=request.Nonce;
        Interlocked.Exchange(ref fleetPullRequestId,owner);
        try {
            new Thread(delegate() {
                try {
                    var config=LoadConfig();
                    FleetPull.AuthorizeReinstallLaunch(root,request,()=>ProbeFleet(config),()=>ReadFleetUpgradeState()==true,
                        ()=>DateTime.UtcNow,stopped,config.Node.OwnerSid);
                } catch (BrokerRefusal e) {
                    try { FleetPull.RefuseReinstallLaunch(request,e.Code,e.Reasons); } catch {}
                } catch {
                    try { FleetPull.RefuseReinstallLaunch(request,"FLEET_REINSTALL_BROKER_UNAVAILABLE"); } catch {}
                } finally { Interlocked.CompareExchange(ref fleetPullRequestId,null,owner); }
            }) {IsBackground=true}.Start();
        } catch { Interlocked.CompareExchange(ref fleetPullRequestId,null,owner); throw; }
        #pragma warning restore 420
    }
    Renewal.Connection ProbeFleet(BrokerConfig config, string operation = null, string grant = null) {
        Renewal.Require(Interlocked.CompareExchange(ref renewalBusy,1,0)==0,"RENEW_BUSY");
        try {
            using (var key = RenewalKey.Open()) {
                var store = new RenewalFiles(root,"ci",config.Node.ControllerSid);
                var gateway = RenewalGateway.Open(root,config,"ci",key);
                string hash = Renewal.Digest(Renewal.Token(store.Read("token")));
                var live = gateway.Probe(hash);
                if (operation != null) gateway.DelistForUpgrade(hash,live,operation,grant);
                return live;
            }
        } finally { Interlocked.Exchange(ref renewalBusy,0); }
    }
    Dictionary<string,object> StartFleetPull(string id, Dictionary<string,object> request, string outFile) {
        string grant = Renewal.Str(request,"grantId");
        #pragma warning disable 420 // A volatile field taken by ref for the claim; every other access stays volatile.
        if (Interlocked.CompareExchange(ref fleetPullRequestId,id,null)!=null) return FleetPull.Answer(root,id,grant,"FLEET_BROKER_BUSY",null);
        try {
            new Thread(delegate() {
                Dictionary<string,object> answer;
                try {
                    var config = LoadConfig();
                    Func<string,string,Dictionary<string,object>> assemble=(run,script)=>FleetPull.Assemble(root,run,script,
                        Path.Combine(root,"runtime","node.exe"),stopped);
                    answer = FleetPull.IsReinstall(request)
                        ? FleetPull.PublishReinstall(root,id,request,() => ProbeFleet(config),() => DateTime.UtcNow,assemble,
                            stopped,config.Node.OwnerSid)
                        : FleetPull.Submit(root,id,config.Node.NodeName,() => ProbeFleet(config),request,
                        () => DateTime.UtcNow,assemble,stopped,
                        (operation,targetGrant) => ProbeFleet(config,operation,targetGrant));
                } catch (BrokerRefusal error) { answer = FleetPull.Refused(root,id,grant,error); }
                catch (Exception) { answer = FleetPull.Answer(root,id,grant,"FLEET_BROKER_UNCONFIRMED",null); }
                try {
                    var bytes = Encoding.UTF8.GetBytes(Renewal.Json(answer));
                    using (var file = new FileStream(outFile,FileMode.CreateNew,FileAccess.Write,FileShare.None,4096,FileOptions.WriteThrough)) {
                        file.Write(bytes,0,bytes.Length); file.Flush(true);
                    }
                } catch (Exception) { /* The durable claim prevents a retry with this request ID. */ }
                finally { Interlocked.CompareExchange(ref fleetPullRequestId,null,id); }
            }) { IsBackground=true }.Start();
            return null;
        } catch { Interlocked.CompareExchange(ref fleetPullRequestId,null,id); throw; }
        #pragma warning restore 420
    }
    const string RenewResponse="whimwren.independent-ci.connection-renew-response/1";
    void StartRenewal(string id,string kind,string outFile) {
        // Slow HTTPS or a TPM failure cannot occupy the SCM swap worker. Only one journal writer at a time.
        if(Interlocked.CompareExchange(ref renewalBusy,1,0)!=0) {
            WritePublicRecord(outFile,Renewal.Json(new {contract=RenewResponse,requestId=id,kind=kind,code="RENEW_BUSY"}));
            return;
        }
        try {
            renewalRequestId=id;
            new Thread(delegate() {
                string code="RENEW_UNAVAILABLE";BrokerRefusal rejection=null;Renewal.Connection result=null;
                try {
                    var config=LoadConfig();
                    using(var identity=System.Security.Principal.WindowsIdentity.GetCurrent()) Renewal.Require(identity.IsSystem,"RENEW_IDENTITY_KEY_UNAVAILABLE");
                    using(var key=RenewalKey.Open()) {
                        var gateway=RenewalGateway.Open(root,config,kind,key);
                        result=gateway.Run(new RenewalFiles(root,kind,config.Node.ControllerSid),id,standbyConfirmation);
                    }
                    code=null;
                } catch(BrokerRefusal refusal) {code=refusal.Code;rejection=refusal;}
                catch(CryptographicException) {code="RENEW_IDENTITY_KEY_UNAVAILABLE";}
                catch(Exception) {code="RENEW_UNAVAILABLE";}
                try {
                    WritePublicRecord(outFile,Renewal.Json(new {contract=RenewResponse,requestId=id,kind=kind,code=code,
                        outcome=result==null?null:result.Outcome,confirmationId=result==null?null:result.ConfirmationId,
                        effectiveAt=result==null?null:result.EffectiveAt,renewalWindowOpensAt=result==null?null:result.WindowStamp,
                        grantRequestId=rejection==null?null:rejection.GrantRequestId,retryAfterSeconds=rejection==null?null:rejection.RetryAfterSeconds,
                        bindingId=result==null?null:result.Binding,expiresAt=result==null?null:Renewal.Stamp(result.Expires)}));
                } catch(Exception) { /* A new daily request recovers through the private intent. */ }
                finally {renewalRequestId=null;Interlocked.Exchange(ref renewalBusy,0);}
            }) { IsBackground=true }.Start();
        } catch {renewalRequestId=null;Interlocked.Exchange(ref renewalBusy,0);throw;}
    }
    bool OriginalStopped(BrokerConfig c, bool alreadyInSession)
    {
        if (!alreadyInSession) ResidentScmV2.BeginSession(false);
        try { return ResidentScmV2.Matches(ResidentScmV2.ReadSnapshot(), c.OriginalBinary, c.StableDigest, true); }
        finally { if (!alreadyInSession) ResidentScmV2.EndSession(); }
    }

    // If the runner is STOPPED on the installed helper (a crash between stop and restore, or a helper
    // that outlived its deadline and stopped later), put the original back. A running helper is never
    // touched; nothing but the binary path is ever changed.
    void RestoreStoppedHelper()
    {
        try
        {
            var c = LoadConfig(); var helper = HelperBinary(c);
            ResidentScmV2.BeginSession(true);
            try
            {
                var s = ResidentScmV2.ReadSnapshot();
                if (ResidentScmV2.Matches(s, helper, c.StableDigest, true)) ResidentScmV2.SwitchOnlyBinary(helper, c.OriginalBinary, c.StableDigest);
            }
            finally { ResidentScmV2.EndSession(); }
        }
        catch (Exception) { /* busy mutex or not on the helper: reported through the next swap's before-check */ }
    }

    Dictionary<string, object> Handle(string id, byte[] bytes)
    {
        if (bytes.Length == 0 || bytes.Length > MaxRequestBytes) throw new BrokerRefusal("BROKER_REQUEST_SIZE");
        Dictionary<string, object> v;
        try { v = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(bytes)); } catch { throw new BrokerRefusal("BROKER_REQUEST_SHAPE"); }
        if (v == null || v.Count != 5 || !(v.ContainsKey("contract") && v.ContainsKey("stage") && v.ContainsKey("nonce") && v.ContainsKey("deadline") && v.ContainsKey("configSha256"))
            || (v["contract"] as string) != RequestContract) throw new BrokerRefusal("BROKER_REQUEST_SHAPE");
        if (!(v["stage"] is int)) throw new BrokerRefusal("BROKER_REQUEST_FIELDS");
        int stage = (int)v["stage"]; string nonce = v["nonce"] as string; string config = v["configSha256"] as string; string deadlineText = v["deadline"] as string;
        if (!RuntimeStageValid(stage) || nonce == null || !Hex32.IsMatch(nonce) || config == null || !Hex64.IsMatch(config) || deadlineText == null || !Iso.IsMatch(deadlineText)) throw new BrokerRefusal("BROKER_REQUEST_FIELDS");
        DateTime deadline = DateTime.Parse(deadlineText, null, System.Globalization.DateTimeStyles.AdjustToUniversal | System.Globalization.DateTimeStyles.AssumeUniversal);
        if (deadline > DateTime.UtcNow.AddMilliseconds(StageMilliseconds[stage - 1] + 180000)) throw new BrokerRefusal("BROKER_REQUEST_FIELDS");
        if (deadline < DateTime.UtcNow.AddMinutes(2)) throw new BrokerRefusal("BROKER_REQUEST_EXPIRED");
        var c = LoadConfig();
        // The helper path is fixed, never taken from the request; its bytes must be the allow-listed ones.
        var helperPath = Path.Combine(root, "helpers", c.HelperName);
        if (ShaFile(helperPath) != c.HelperSha256) throw new BrokerRefusal("BROKER_HELPER_NOT_ALLOW_LISTED");
        return Swap(id, c, stage, nonce, config, deadline);
    }

    // Owner abort (DESIGN §6.5), checked every StopPollMs (200 ms) while the helper of this swap runs. Returns true once the
    // stop request is settled (sent, refused or no longer needed), false to look again on the next poll: the helper is still
    // starting or younger than StopRequest.GraceSeconds (StopRequest.Decide), or a read, a status query or the control
    // call failed in a way that may pass (the resident may still be writing the request; a sharing violation; a
    // momentary SCM error). Those are tried for StopAttempts polls (10 s), then settled with a refusal code.
    const int StopAttempts = 50; // 50 x StopPollMs (200 ms) = the same 10 s window as the former 10 x 1 s
    bool TryOwnerStop(string id, int stage, string nonce, string configSha256, DateTime startedHelperAt, ref int attempts)
    {
        var file = Path.Combine(root, "broker", "requests", id + ".stop");
        if (!File.Exists(file)) return false;
        string code;
        try
        {
            StopRequest.Validate(ReadBounded(file), id, nonce, stage, configSha256);
            var s = ResidentScmV2.ReadStatus();
            var decision = StopRequest.Decide(s.State, s.Pid, ResidentScmV2.IndependentStartPid, (DateTime.UtcNow - startedHelperAt).TotalSeconds);
            if (decision == null) return false;
            if (decision != "SEND") code = decision;
            else if (RunnerStop.Send()) code = "STOP_SENT";
            // Not accepted: look again. A control that did reach the helper (an answer lost in a timeout) normally shows as
            // STOP_PENDING or STOPPED next second and settles as HELPER_ALREADY_STOPPING. If the helper's handler was held
            // up past the SCM timeout it may be sent again; that is harmless: the handler only sets its cancelled flag and
            // terminates the same job object it created. Effective once.
            else if (++attempts < StopAttempts) return false;
            else code = "STOP_NOT_ACCEPTED";
        }
        catch (BrokerRefusal r)
        {
            // A request still being written reads as a size or shape refusal for a moment; every other refusal is final.
            if ((r.Code == "BROKER_STOP_SHAPE" || r.Code == "BROKER_REQUEST_SIZE") && ++attempts < StopAttempts) return false;
            code = r.Code == "BROKER_REQUEST_SIZE" ? "BROKER_STOP_SHAPE" : r.Code;
        }
        catch (Exception)
        {
            if (++attempts < StopAttempts) return false;
            code = "BROKER_STOP_UNCONFIRMED";
        }
        try
        {
            var receipt = new Dictionary<string, object> { { "contract", StopRequest.ReceiptContract }, { "requestId", id }, { "code", code }, { "at", DateTime.UtcNow.ToString("o") } };
            var b = Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(receipt));
            using (var f = new FileStream(Path.Combine(root, "broker", "responses", id + ".stop.json"), FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, FileOptions.WriteThrough)) { f.Write(b, 0, b.Length); f.Flush(true); }
        }
        catch (Exception) { /* the swap answer and the helper's own receipt remain the evidence */ }
        return true;
    }

    Dictionary<string, object> Swap(string id, BrokerConfig c, int stage, string nonce, string configSha256, DateTime deadline)
    {
        var r = Response(id); var helper = HelperBinary(c);
        try { ResidentScmV2.BeginSession(true); }
        // Another controller tool holds the mutation mutex: nothing was changed by this request, but the
        // runner state is not known to this broker either (the resident re-reads it and HALTs).
        catch (Exception) { r["code"] = "BROKER_BUSY"; return r; }
        bool switched = false;
        try
        {
            if (!ResidentScmV2.Matches(ResidentScmV2.ReadSnapshot(), c.OriginalBinary, c.StableDigest, true)) { r["code"] = "BROKER_RUNNER_NOT_ORIGINAL_STOPPED"; return r; }
            r["stableBefore"] = true;
            ResidentScmV2.SwitchOnlyBinary(c.OriginalBinary, helper, c.StableDigest); switched = true;
            try { r["helperPid"] = (long)ResidentScmV2.StartOnce(helper, c.StableDigest, nonce, configSha256, new DateTimeOffset(deadline, TimeSpan.Zero)); r["started"] = true; }
            catch (Exception) { r["code"] = "BROKER_PID_HANDSHAKE_UNCONFIRMED"; }
            finally { r["startCallIssued"] = ResidentScmV2.StartCallIssued; if (ResidentScmV2.IndependentStartPid > 0) r["helperPid"] = (long)ResidentScmV2.IndependentStartPid; }
            // Wait for the helper to stop by itself (it enforces its own deadline and drains its tree), or after the
            // one SERVICE_CONTROL_STOP of an Owner abort of this very swap (TryOwnerStop).
            bool stopped = false, stopSettled = !(bool)r["started"]; int stopAttempts = 0; var startedHelperAt = DateTime.UtcNow;
            while (DateTime.UtcNow < deadline)
            {
                if (ResidentScmV2.ReadStatus().State == 1) { stopped = true; break; }
                if (!stopSettled) stopSettled = TryOwnerStop(id, stage, nonce, configSha256, startedHelperAt, ref stopAttempts);
                Thread.Sleep(StopPollMs);
            }
            if (!stopped && ResidentScmV2.ReadStatus().State == 1) stopped = true;
            r["stoppedInTime"] = stopped;
            if (!stopped) { if (r["code"] == null) r["code"] = "BROKER_HELPER_NOT_STOPPED_IN_TIME"; return r; }
            ResidentScmV2.SwitchOnlyBinary(helper, c.OriginalBinary, c.StableDigest); switched = false;
            bool after = ResidentScmV2.Matches(ResidentScmV2.ReadSnapshot(), c.OriginalBinary, c.StableDigest, true);
            r["restored"] = after; r["accountUnchanged"] = after; r["stableAfter"] = after;
            if (!after && r["code"] == null) r["code"] = "BROKER_ORIGINAL_NOT_RESTORED";
            if (r["code"] == null && (bool)r["started"]) r["ok"] = true;
            return r;
        }
        catch (Exception)
        {
            if (r["code"] == null) r["code"] = switched ? "BROKER_ORIGINAL_NOT_RESTORED" : "BROKER_UNCONFIRMED";
            return r;
        }
        finally
        {
            r["configurationConflict"] = ResidentScmV2.HasConflict;
            if ((bool)r["configurationConflict"]) { r["ok"] = false; if (r["code"] == null) r["code"] = "BROKER_CONFIGURATION_CONFLICT"; }
            ResidentScmV2.EndSession();
        }
    }

    // "--stable-digest": install-time, read-only (see ResidentScmV2.InstallTimeStableDigest); the
    // elevated install pins the printed digest into config\broker.json. Any other argv is the service.
    public static void Main(string[] args)
    {
        if(args.Length==1 && args[0]=="--renew-key-check") {
            Console.WriteLine(Renewal.Json(RenewalKeyAccessV2.Observation()));return;
        }
        if(args.Length==1 && args[0]=="--renew-companion-check") {
            var v=RenewalKeyAccessV2.Observation();
            foreach(string name in new[]{"ci-admission.token","ci-admission.connection.json"}) {
                string path=Path.Combine(Path.GetDirectoryName(NodeProfileV2.FixedResidentRoot),"secrets",name);
                v[name]=Renewal.FileAccessObservation(path);
            }
            Console.WriteLine(Renewal.Json(v));return;
        }
        if(args.Length==1 && args[0]=="--runner-jit") { Environment.ExitCode=RunnerJit.Verb(Console.In,Console.Out); return; }
        if(args.Length==3 && args[0]=="--renew-ci-once") { Environment.ExitCode=RenewalGateway.ReinstallOnce(args[1],args[2]); return; }
        if (args.Length > 0 && args[0] == "--stable-digest") {
            if(args.Length!=4||!NodeProfileV2.Hash(args[2])||!NodeProfileV2.Hash(args[3]))throw new ArgumentException("--stable-digest ROOT ACCEPTANCE_SHA256 NODE_PROFILE_SHA256");
            using(var profile=NodeProfileV2.LoadAccepted(args[1],args[2],args[3]))Console.Out.WriteLine(ResidentScmV2.InstallTimeStableDigest());return;
        }
        Run(new SwapBroker(args));
    }
}


// The resident names a grant. The signed CI probe authorizes assembly inside the Broker's ACL.
internal static class FleetPull {
    const string Kind = "fleet-pull";
    const string ReinstallKind = "fleet-reinstall";
    const string DeliveryRoot = @"C:\ProgramData\WhimwrenFleetDelivery";
    const string RequestContract = "whimwren.independent-ci.resident-upgrade-request/1";
    const string Prepared = "FLEET_NODE_UPGRADE_PREPARED_NOT_REQUESTED";
    const string NeedsReinstall = "FLEET_NODE_UPGRADE_NEEDS_REINSTALL";
    const string AlreadyCurrent = "FLEET_NODE_ALREADY_AT_THIS_PACKAGE";
    const int IdleWindowMs = 45000;
    static readonly string[] TargetFields = {"repository","version","grant_id","receipt_id","accepted_at",
        "request_sha256","archive_sha256","acceptance_sha256"};
    static readonly Regex Version = new Regex(@"\A[A-Za-z0-9][A-Za-z0-9._+-]*\z");
    static readonly Regex NodeName = new Regex("^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$");
    internal static Dictionary<string,object> Parse(byte[] bytes) {
        Dictionary<string,object> request;
        try { request = Renewal.Object(new UTF8Encoding(false,true).GetString(bytes)); }
        catch (Exception) { return null; } // The existing routes still own their invalid requests.
        if (Renewal.Str(request,"kind") != Kind && !IsReinstall(request)) return null;
        Renewal.Require(request.Count==(IsReinstall(request)?3:2) && Renewal.Id(Renewal.Str(request,"grantId")) &&
            (!IsReinstall(request) || Renewal.Id(Renewal.Str(request,"refusalId"))),"FLEET_BROKER_REQUEST_REFUSED");
        return request;
    }
    internal static bool IsReinstall(Dictionary<string,object> request) { return Renewal.Str(request,"kind")==ReinstallKind; }
    static string Taken(string root, string grant) { return Path.Combine(root,"broker","responses","fleet-"+grant+".taken"); }
    internal static Dictionary<string,object> Answer(string root, string id, string grant, string code, string status,
        Dictionary<string,object> target = null, bool? delivered = null) {
        return new Dictionary<string,object> {{"requestId",id},{"grantId",grant},{"ok",code==null},{"code",code},{"status",status},
            {"targetFingerprint",target},
            {"delivered",delivered ?? (File.Exists(Taken(root,"request-"+id)) || File.Exists(Taken(root,grant)))}};
    }
    internal static Dictionary<string,object> Refused(string root, string id, string grant, BrokerRefusal error) {
        var answer = Answer(root,id,grant,error.Code,null);
        if (error.Reasons != null) answer["codes"] = error.Reasons;
        return answer;
    }
    internal static Dictionary<string,object> Interrupted(string root, string id, byte[] bytes, string code) {
        var request = Parse(bytes);
        return request==null ? null : Answer(root,id,Renewal.Str(request,"grantId"),code,null);
    }
    static Dictionary<string,object> ReadJson(string file, int max, string expectedHash) {
        Renewal.Require((File.GetAttributes(file)&(FileAttributes.Directory|FileAttributes.ReparsePoint))==0,"FLEET_BROKER_PATH_REFUSED");
        using (var stream = new FileStream(file,FileMode.Open,FileAccess.Read,FileShare.Read)) {
            Renewal.Require(stream.Length>0 && stream.Length<=max,"FLEET_BROKER_FILE_SIZE");
            var bytes = new byte[(int)stream.Length];
            int read = 0;
            while (read < bytes.Length) {
                int length = stream.Read(bytes,read,bytes.Length-read);
                Renewal.Require(length>0,"FLEET_BROKER_FILE_CHANGED");
                read += length;
            }
            if (expectedHash!=null) Renewal.Require(NodeProfileV2.HashBytes(bytes)==expectedHash,"FLEET_BROKER_FILE_CHANGED");
            return new JavaScriptSerializer { MaxJsonLength=max }.Deserialize<Dictionary<string,object>>(new UTF8Encoding(false,true).GetString(bytes));
        }
    }
    static void VerifyDirectory(string root, string directory) {
        Renewal.Require(directory.StartsWith(root.TrimEnd('\\')+"\\",StringComparison.OrdinalIgnoreCase),"FLEET_BROKER_PATH_REFUSED");
        for (var dir = directory; !string.Equals(dir,root,StringComparison.OrdinalIgnoreCase); dir = Path.GetDirectoryName(dir)) {
            var attr = File.GetAttributes(dir);
            Renewal.Require((attr&(FileAttributes.Directory|FileAttributes.ReparsePoint))==FileAttributes.Directory,"FLEET_BROKER_PATH_REFUSED");
        }
    }
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr security, IntPtr name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] info, int length);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    internal static Dictionary<string,object> Assemble(string root, string run, string script, string runtime, WaitHandle stopped,
        string testTemp = null, string releaseBase = null) {
        const int timeoutMs = 30 * 60 * 1000;
        if (testTemp==null) {
            foreach (var file in new[]{script,runtime}) {
                VerifyDirectory(root,Path.GetDirectoryName(file));
                Renewal.Require((File.GetAttributes(file)&(FileAttributes.Directory|FileAttributes.ReparsePoint))==0,
                    "FLEET_BROKER_PATH_REFUSED");
            }
        }
        var start = new ProcessStartInfo(runtime,"\""+script+"\" --root \""+root+"\" --run \""+run+"\"") {
            WorkingDirectory=run, UseShellExecute=false, CreateNoWindow=true,
            RedirectStandardInput=true, RedirectStandardOutput=true, RedirectStandardError=true,
            StandardOutputEncoding=Encoding.UTF8
        };
        var env = start.EnvironmentVariables;
        env.Clear();
        string windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        env["SystemRoot"] = windows;
        env["WINDIR"] = windows;
        env["PATH"] = Environment.SystemDirectory;
        env["TEMP"] = env["TMP"] = testTemp ?? run;
        // Whimwren 改名 B4：测试标记两个名字都设，改名前的子进程脚本只认旧名 CLUED_UNDER_TEST。
        if (testTemp!=null) { env["WHIMWREN_UNDER_TEST"] = "1"; env["CLUED_UNDER_TEST"] = "1"; }
        // d81efffe: the Release override exists only in fixture runs. Production clears every variable here.
        if (testTemp!=null && releaseBase!=null) env["FLEET_RELEASE_BASE"] = releaseBase;
        env["FLEET_UPGRADE_DEADLINE_MS"] = (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + timeoutMs - 30000)
            .ToString(System.Globalization.CultureInfo.InvariantCulture);

        // The Broker holds the only job handle. Closing it ends this child and its descendants.
        IntPtr job = CreateJobObjectW(IntPtr.Zero,IntPtr.Zero);
        Renewal.Require(job!=IntPtr.Zero,"FLEET_UPGRADE_CHILD_JOB_FAILED");
        try {
            var limits = new byte[IntPtr.Size==8 ? 144 : 112];
            limits[17] = 0x20; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE at offset 16
            Renewal.Require(SetInformationJobObject(job,9,limits,limits.Length),"FLEET_UPGRADE_CHILD_JOB_FAILED");
            var elapsed = Stopwatch.StartNew();
            using (var child = Process.Start(start)) {
                if (!AssignProcessToJobObject(job,child.Handle)) {
                    if (!child.HasExited) child.Kill();
                    throw new BrokerRefusal("FLEET_UPGRADE_CHILD_JOB_FAILED");
                }
                var output = child.StandardOutput.ReadToEndAsync();
                child.BeginErrorReadLine();
                child.StandardInput.Write("assemble\n");
                child.StandardInput.Close();
                while (!child.WaitForExit(250)) {
                    Renewal.Require(stopped==null || !stopped.WaitOne(0),"BROKER_REQUEST_INTERRUPTED_NOT_REPEATED");
                    Renewal.Require(elapsed.ElapsedMilliseconds<timeoutMs,"FLEET_UPGRADE_CHILD_TIMEOUT");
                }
                CloseHandle(job);
                job = IntPtr.Zero;
                Renewal.Require(child.ExitCode==0 && output.Wait(5000),"FLEET_UPGRADE_CHILD_FAILED");
                var line = output.Result.TrimEnd('\r','\n');
                Renewal.Require(line.Length>0 && line.Length<=4096 && line.IndexOfAny(new[]{'\r','\n'})<0,"FLEET_UPGRADE_CHILD_FAILED");
                return Renewal.Object(line);
            }
        } finally { if (job!=IntPtr.Zero) CloseHandle(job); }
    }
    static void CheckSealedTarget(Renewal.Connection live) {
        var target=live.FleetTarget;
        object data, others;
        Renewal.Require(target!=null && target.TryGetValue("holder_package",out data) &&
            target.TryGetValue("has_other_healthy",out others) && others is bool,"FLEET_MAINTENANCE_UNAVAILABLE");
        var info=target["holder_package"] as Dictionary<string,object>;
        string state=Renewal.Str(info,"maintenance");
        Renewal.Require(state=="available" || state=="delisted","FLEET_MAINTENANCE_BLOCKED");
        Renewal.Require(!live.OnDuty || Equals(target["has_other_healthy"],false) || state=="delisted" ||
            Renewal.Str(info,"classification")=="current","FLEET_WAITING_FOR_HANDOVER");
    }
    static void CheckPeers(string root, Dictionary<string,object> target) {
        string version = Renewal.Str(target,"version"), requestSha = Renewal.Str(target,"request_sha256");
        Renewal.Require(Version.IsMatch(version ?? "") && NodeProfileV2.Hash(requestSha),"FLEET_TARGET_CHANGED");
        var bundle = Path.Combine(root,"bundles","fleet-pull",requestSha);
        VerifyDirectory(root,bundle);
        var accepted = ReadJson(Path.Combine(bundle,"fleet-node-"+version+".acceptance-request.json"),16*1024*1024,requestSha);
        string source = Renewal.Str(accepted,"ciSourceManifestSha256");
        object otherSources = null;
        Renewal.Require(NodeProfileV2.Hash(source) && target.TryGetValue("other_sources",out otherSources) &&
            otherSources is System.Collections.IList,"FLEET_WAITING_FOR_PEERS");
        foreach (object peer in (System.Collections.IList)otherSources)
            Renewal.Require((peer as string)==source,"FLEET_WAITING_FOR_PEERS");
    }
    static FileStream ConfirmIdle(string root, string id, Dictionary<string,object> target, Func<DateTime> clock, WaitHandle stopped, out DateTime deadline) {
        const string waiting = "FLEET_WAITING_FOR_IDLE";
        string challenge = Path.Combine(root,"broker","responses",id+".idle");
        string reply = Path.Combine(root,"broker","requests",id+".idle");
        string nonce = Guid.NewGuid().ToString("D");
        long expiresAt = new DateTimeOffset(clock()).ToUnixTimeMilliseconds() + IdleWindowMs;
        deadline = DateTimeOffset.FromUnixTimeMilliseconds(expiresAt).UtcDateTime;
        var elapsed = Stopwatch.StartNew();
        SwapBroker.WritePublicRecord(challenge,Renewal.Json(new {requestId=id,nonce=nonce,expiresAt=expiresAt,targetFingerprint=target}));
        while (clock()<deadline && elapsed.ElapsedMilliseconds<IdleWindowMs) {
            Dictionary<string,object> ack = null;
            try { ack = ReadJson(reply,4096,null); }
            catch (IOException) { /* 确认文件尚未写完或尚未创建。 */ }
            if (ack!=null) {
                object idle;
                Renewal.Require(Renewal.Str(ack,"requestId")==id && Renewal.Str(ack,"nonce")==nonce &&
                    Renewal.Number(ack,"expiresAt")==expiresAt && ack.TryGetValue("idle",out idle) && object.Equals(idle,true),waiting);
                // 常驻在确认过期后检查此独占句柄，再恢复执行队列。
                FileStream hold;
                try { hold = File.Open(challenge,FileMode.Open,FileAccess.Read,FileShare.None); }
                catch (IOException) { throw new BrokerRefusal(waiting); }
                if (clock()<deadline && elapsed.ElapsedMilliseconds<IdleWindowMs && (stopped==null || !stopped.WaitOne(0))) return hold;
                hold.Dispose();
                break;
            }
            if (stopped==null) Thread.Sleep(SwapBroker.RequestPollMs);
            else if (stopped.WaitOne(SwapBroker.RequestPollMs)) break;
        }
        throw new BrokerRefusal(waiting);
    }
    internal static Dictionary<string,object> Submit(string root, string id, string node, Func<Renewal.Connection> probe,
        Dictionary<string,object> request, Func<DateTime> clock, Func<string,string,Dictionary<string,object>> assemble,
        WaitHandle stopped = null, Func<string,string,Renewal.Connection> delist = null) {
        string decision = Renewal.Str(request,"grantId");
        Renewal.Require(Renewal.Id(id) && Renewal.Id(decision) && NodeName.IsMatch(node),"FLEET_BROKER_REQUEST_REFUSED");
        var mark = Taken(root,decision);
        var observed = probe();
        var target = observed.FleetTarget;
        Renewal.Require(Renewal.Str(target,"grant_id")==decision,"FLEET_TARGET_CHANGED");
        bool sealedFleet = target.ContainsKey("holder_package");
        if (sealedFleet) CheckSealedTarget(observed);
        if (!sealedFleet) {
            Renewal.Require(!File.Exists(mark),"FLEET_TARGET_ALREADY_REQUESTED");
            if (observed.OnDuty) CheckPeers(root,target);
        }

        var currentFile = Path.Combine(root,"upgrade","current.json");
        var current = ReadJson(currentFile,65536,null);
        var residentSha = Renewal.Str(current,"residentManifestSha256");
        var upgradeOrdinal = Renewal.Number(current,"upgradeOrdinal");
        Renewal.Require(NodeProfileV2.Hash(residentSha) && upgradeOrdinal>0,"FLEET_UPGRADE_ORDINAL_CHANGED");
        var src = Path.Combine(root,"resident",residentSha,"src");
        var parent = Path.Combine(root,"broker","fleet-pull");
        Directory.CreateDirectory(parent);
        VerifyDirectory(root,parent);
        var run = Path.Combine(parent,Guid.NewGuid().ToString("N").Substring(0,16));
        Directory.CreateDirectory(run);
        using (var input = new FileStream(Path.Combine(run,"target.json"),FileMode.CreateNew,FileAccess.Write,FileShare.None)) {
            var bytes = Encoding.UTF8.GetBytes(Renewal.Json(new { at=Renewal.Stamp(clock()), code=(string)null,
                onDuty=observed.OnDuty, fleetTarget=target }));
            input.Write(bytes,0,bytes.Length);
        }
        var answer = assemble(run,Path.Combine(src,"fleet-assemble-main.mjs"));
        string status = Renewal.Str(answer,"status"), code = Renewal.Str(answer,"code");
        if (status!=Prepared && status!=NeedsReinstall && status!=AlreadyCurrent) return Answer(root,id,decision,code,status);

        string package = Renewal.Str(answer,"packageDir"), sha = Renewal.Str(answer,"packageManifestSha256");
        if (status==Prepared) {
            Renewal.Require(package!=null && package.Length<=260 && Path.GetFullPath(package)==package &&
                package.StartsWith(run+"\\",StringComparison.OrdinalIgnoreCase) && NodeProfileV2.Hash(sha),"FLEET_BROKER_PATH_REFUSED");
            VerifyDirectory(root,package);
            ReadJson(Path.Combine(package,"package-manifest.json"),16*1024*1024,sha);
        }

        // 每个结果都绑定组装时的签名目标和本机安装。
        var latest = probe();
        var fingerprint = new Dictionary<string,object>();
        foreach (var field in TargetFields) {
            string value = Renewal.Str(latest.FleetTarget,field);
            Renewal.Require(value==Renewal.Str(target,field),"FLEET_TARGET_CHANGED");
            fingerprint.Add(field,value);
        }
        if (sealedFleet) CheckSealedTarget(latest);
        if (latest.OnDuty) {
            Renewal.Require(observed.OnDuty,"FLEET_ROLE_CHANGED");
            if (!sealedFleet) CheckPeers(root,latest.FleetTarget);
        }
        DateTime idleDeadline = DateTime.MaxValue;
        using (var idle = status==Prepared && latest.OnDuty ? ConfirmIdle(root,id,fingerprint,clock,stopped,out idleDeadline) : null) {
            current = ReadJson(currentFile,65536,null);
            Renewal.Require(Renewal.Number(current,"upgradeOrdinal")==upgradeOrdinal && Renewal.Str(current,"residentManifestSha256")==residentSha,
                "FLEET_UPGRADE_ORDINAL_CHANGED");
            if (status!=Prepared) {
                var result=Answer(root,id,decision,code,status,fingerprint,sealedFleet ? (bool?)false : null);
                if (status==NeedsReinstall && sealedFleet) {
                    result["nodeId"]=latest.Node; result["bindingId"]=latest.Binding; result["bindingGeneration"]=latest.Generation;
                    result["upgradeOrdinal"]=upgradeOrdinal; result["installReceiptSha256"]=Renewal.Str(current,"installReceiptSha256");
                }
                return result;
            }
            if (sealedFleet) {
                Renewal.Require(delist!=null,"FLEET_MAINTENANCE_UNAVAILABLE");
                var isolated=delist(id,decision);
                Renewal.Require(Renewal.Str(isolated.FleetTarget,"grant_id")==decision &&
                    Equals(isolated.FleetTarget["install_ready"],true),"FLEET_MAINTENANCE_DRAINING");
                string operation=Renewal.Str(isolated.FleetTarget,"operation_id");
                Renewal.Require(Renewal.Id(operation),"FLEET_MAINTENANCE_DRAINING");
                // 回滚可能重新选中曾经安装过的 Grant。相同维护操作仍只能投递一次。
                mark=Taken(root,"operation-"+operation);
                Renewal.Require(!File.Exists(mark),"FLEET_TARGET_ALREADY_REQUESTED");
            }
            Renewal.Require(Renewal.Number(answer,"fromUpgradeOrdinal")==upgradeOrdinal,"FLEET_UPGRADE_ORDINAL_CHANGED");
            var now = clock();
            Renewal.Require(now<idleDeadline,"FLEET_WAITING_FOR_IDLE");
            using (var claim = new FileStream(mark,FileMode.CreateNew,FileAccess.Write,FileShare.None,1,FileOptions.WriteThrough)) {
                claim.WriteByte(1); claim.Flush(true);
            }
            if (sealedFleet) {
                using (var sent=new FileStream(Taken(root,"request-"+id),FileMode.CreateNew,FileAccess.Write,FileShare.None,1,FileOptions.WriteThrough)) {
                    sent.WriteByte(1); sent.Flush(true);
                }
            }
            var requestBytes=Encoding.UTF8.GetBytes(Renewal.Json(new { contract=RequestContract, requestId=id, node=node,
                packageManifestSha256=sha, packageDirectory=package, acceptanceDecisionRef=decision, drainMaxMinutes=120,
                note="", requestedAt=Renewal.Stamp(now), nonce=Guid.NewGuid().ToString("N") }));
            long ms = (long)(now - new DateTime(1970,1,1,0,0,0,DateTimeKind.Utc)).TotalMilliseconds;
            var name=ms.ToString("D13")+"-"+id.Replace("-","").Substring(0,12)+".json";
            using (var inbox = new FileStream(Path.Combine(root,"upgrade","inbox",name),FileMode.CreateNew,FileAccess.Write,FileShare.None,4096,FileOptions.WriteThrough)) {
                inbox.Write(requestBytes,0,requestBytes.Length); inbox.Flush(true);
            }
        }
        return Answer(root,id,decision,code,status,fingerprint);
    }

    static void CheckReinstallTarget(Renewal.Connection live, Dictionary<string,object> fingerprint) {
        var target=live==null?null:live.FleetTarget;
        Renewal.Require(target!=null,"FLEET_TARGET_CHANGED");
        foreach (var field in TargetFields)
            Renewal.Require(Renewal.Str(target,field)==Renewal.Str(fingerprint,field),"FLEET_TARGET_CHANGED");
        object eligible, peers;
        Renewal.Require(target.TryGetValue("reinstall_eligible",out eligible) && Equals(eligible,true),"FLEET_MAINTENANCE_BLOCKED");
        // 重装不看现装与当班：目标已接受、服务端准许即可；节点手上的活随租约到期由别的节点接走。
        Renewal.Require(target.TryGetValue("has_other_healthy",out peers) && peers is bool,"FLEET_WAITING_FOR_HANDOVER");
    }

    static void CheckDeliveryAcl(string dir) {
        Renewal.Require((File.GetAttributes(dir)&(FileAttributes.Directory|FileAttributes.ReparsePoint))==FileAttributes.Directory,
            "FLEET_REINSTALL_ROOT_REFUSED");
        var acl=Directory.GetAccessControl(dir);
        NodeProfilePublicFileV2.ValidateBootstrapAcl(acl.GetSecurityDescriptorBinaryForm(),dir);
        var raw=new RawSecurityDescriptor(acl.GetSecurityDescriptorBinaryForm(),0);
        foreach (GenericAce entry in raw.DiscretionaryAcl) {
            var ace=entry as CommonAce;
            Renewal.Require(ace!=null && !ace.IsCallback,"FLEET_REINSTALL_ROOT_REFUSED");
            if (ace.AceQualifier!=AceQualifier.AccessAllowed) continue;
            string sid=ace.SecurityIdentifier.Value;
            Renewal.Require(sid=="S-1-5-18" || sid=="S-1-5-32-544" ||
                ((uint)ace.AccessMask&~0x001200a9u)==0,"FLEET_REINSTALL_ROOT_REFUSED");
        }
    }

    static Dictionary<string,object> ReadReinstallInstallRecord(string file,int limit,bool fixture,string hash=null,bool optional=false) {
        if (fixture) return optional && !File.Exists(file) ? null : ReadJson(file,limit,hash);
        var raw=RenewalFiles.ReadProtected(file,limit,optional,null,false);
        if (raw==null) return null;
        Renewal.Require(hash==null || Renewal.Digest(raw)==hash,"FLEET_UPGRADE_ORDINAL_CHANGED");
        return Renewal.Object(raw);
    }

    static string ReinstallOperator(string root,string ownerSid,bool fixture) {
        var account=ReadReinstallInstallRecord(Path.Combine(root,"install","companion-account.json"),4096,fixture,optional:true);
        string sid=account==null ? ownerSid : Renewal.Str(account,"operatorSid");
        Renewal.Require((account==null || Renewal.Str(account,"contract")=="whimwren.independent-ci.companion-account/1") &&
            Regex.IsMatch(sid ?? "",@"\AS-1-5-21-(?:[0-9]+-){3}[0-9]+\z"),"FLEET_REINSTALL_OPERATOR_REFUSED");
        return sid;
    }

    static void CheckReinstallEntry(string root,string delivery,string operatorSid,Dictionary<string,object> current,
        Action<string,string> fixtureTask) {
        string receiptHash=Renewal.Str(current,"installReceiptSha256");
        Renewal.Require(NodeProfileV2.Hash(receiptHash),"FLEET_UPGRADE_ORDINAL_CHANGED");
        var receipt=ReadReinstallInstallRecord(Path.Combine(root,"install","install-receipt.json"),262144,fixtureTask!=null,receiptHash);
        if (!receipt.ContainsKey("fleetReinstallEntrySha256"))
            throw new BrokerRefusal(Directory.Exists(delivery) || File.Exists(delivery)
                ? "FLEET_REINSTALL_ENTRY_CHANGED" : "FLEET_REINSTALL_ENTRY_NOT_INSTALLED");
        string expected=Renewal.Str(receipt,"fleetReinstallEntrySha256");
        Renewal.Require(NodeProfileV2.Hash(expected),"FLEET_REINSTALL_ENTRY_CHANGED");
        if (fixtureTask!=null) { fixtureTask(operatorSid,expected); return; }

        const string relative="windows/fleet-reinstall-interactive.ps1";
        string resident=Renewal.Str(current,"residentManifestSha256");
        Renewal.Require(NodeProfileV2.Hash(resident),"FLEET_UPGRADE_ORDINAL_CHANGED");
        var raw=RenewalFiles.ReadProtected(Path.Combine(root,"config","resident-installed-manifest.json"),262144,false,null,false);
        Renewal.Require(Renewal.Digest(raw)==resident,"FLEET_UPGRADE_ORDINAL_CHANGED");
        // JavaScriptSerializer can return ArrayList for the installed manifest.
        // The same IList reader is used to pin the Broker's file-lock probe.
        var entry=SwapBroker.FleetManifestEntry(raw,relative);
        string scriptHash=Renewal.Str(entry,"sha256");
        Renewal.Require(NodeProfileV2.Hash(scriptHash),"FLEET_REINSTALL_ENTRY_CHANGED");
        var script=Path.Combine(root,"resident",resident,relative.Replace('/','\\'));
        var scriptBytes=RenewalFiles.ReadProtected(script,262144,false,null,false);
        Renewal.Require(Renewal.Digest(scriptBytes)==scriptHash,"FLEET_UPGRADE_ORDINAL_CHANGED");
        var psi=new ProcessStartInfo(@"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
            "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \""+script+
            "\" -VerifyInstalledEntry -ExpectedOperatorSid "+operatorSid+" -ExpectedEntrySha256 "+expected);
        psi.UseShellExecute=false; psi.CreateNoWindow=true;
        psi.RedirectStandardOutput=true; psi.RedirectStandardError=true;
        using (var child=Process.Start(psi)) {
            var output=child.StandardOutput.ReadToEndAsync();
            var error=child.StandardError.ReadToEndAsync();
            if (!child.WaitForExit(30000)) { child.Kill(); throw new BrokerRefusal("FLEET_REINSTALL_ENTRY_CHECK_FAILED"); }
            Renewal.Require(output.Wait(1000) && error.Wait(1000),"FLEET_REINSTALL_ENTRY_CHECK_FAILED");
            string result=output.Result.Trim();
            if (child.ExitCode==0 && result=="OK") return;
            switch (result) {
                case "FLEET_REINSTALL_ROOT_REFUSED":
                case "FLEET_REINSTALL_ENTRY_CHANGED":
                case "FLEET_REINSTALL_TASK_READBACK_MISMATCH":
                    throw new BrokerRefusal(result);
                default: throw new BrokerRefusal("FLEET_REINSTALL_ENTRY_CHECK_FAILED");
            }
        }
    }

    // d81efffe: everything one ci observation does after its probe. The service and --fleet-probe-cycle-fixture
    // share this entry. schedule(action) runs on a background thread and returns false while another publish or
    // launch owns fleetPullRequestId; fixture runs (fixtureDelivery != null) call the action synchronously.
    internal static void AfterCiProbe(string root,string json,Renewal.Connection live,Func<Renewal.Connection> probe,
        Func<DateTime> clock,Func<string,string,Dictionary<string,object>> assemble,WaitHandle stopped,string ownerSid,
        string fixtureDelivery=null,Action<string,string> fixtureTask=null,Func<Action,bool> schedule=null) {
        if (json!=null) {
            try {
                if (fixtureDelivery==null) ProjectReinstallProbe(json);
                else SwapBroker.WritePublicRecord(Path.Combine(fixtureDelivery,"probe.json"),json);
            } catch { /* The projection is advisory. */ }
        }
        if (fixtureDelivery==null) {
            try { RecoverReinstallResult(root); } catch { /* Keep the protected journal for the next observation. */ }
            try { MarkDeclinedReinstall(root); } catch { /* Marking is advisory; the next observation sees it again. */ }
        }
        Action self=() => SelfPublishReinstall(root,live,probe,clock,assemble,stopped,ownerSid,fixtureDelivery,fixtureTask);
        if (fixtureDelivery!=null) { self(); return; }
        if (schedule==null) return;
        try { schedule(self); } catch { /* A busy or failing sibling keeps this round's observation only. */ }
    }

    internal static void ProjectReinstallProbe(string json) {
        if (!Directory.Exists(DeliveryRoot)) return;
        CheckDeliveryAcl(DeliveryRoot);
        SwapBroker.WritePublicRecord(Path.Combine(DeliveryRoot,"probe.json"),json);
    }

    static void AllowDeliveryRead(string dir, string operatorSid) {
        var security=Directory.GetAccessControl(dir);
        security.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(operatorSid),FileSystemRights.ReadAndExecute,
            InheritanceFlags.ContainerInherit|InheritanceFlags.ObjectInherit,PropagationFlags.None,AccessControlType.Allow));
        // Protected and inherited ACLs from the Broker tree never included the Owner.
        // Applying the inherited ACE at the moved directory propagates it to its files.
        Directory.SetAccessControl(dir,security);
    }

    const string ReinstallContract="whimwren.independent-ci.fleet-reinstall/1";
    const string ResultContract="whimwren.independent-ci.fleet-reinstall-result/1";
    const string LaunchContract="whimwren.independent-ci.fleet-reinstall-launch/1";
    internal const string LifecycleJournal=@"C:\ProgramData\WhimwrenFleetLifecycle\operation.json";

    static Dictionary<string,object> Child(Dictionary<string,object> value,string key) {
        object item;
        return value!=null && value.TryGetValue(key,out item) ? item as Dictionary<string,object> : null;
    }
    // 本节点自己的装后暂停（规则同 src/install-hold.mjs，T8 钉住与 install.mjs reasonsOf 一致）：现行回执的 installedPackage.version
    // 推出的 hold-after-install reason 与 state\PAUSED.json 的 source.reason 相同才算；版本超 80 字符或不合版本格式时不算（照旧拒）。
    internal static string InstallHoldReason(string version) {
        if (string.IsNullOrEmpty(version) || version.Length>80 || !Version.IsMatch(version)) return null;
        return "fleet-node-reinstall-"+Regex.Replace(version.ToLowerInvariant(),"[^a-z0-9-]","-")+"-hold-after-install";
    }
    // 281ec901: the upgrader's own pause of an operation that is the current ROLLBACK_FAILED is the node's own too: the reinstall
    // deletes the whole resident with it. Same rule as src/install-hold.mjs (pause-kind.mjs 'upgrade' kind: reason
    // "resident-upgrade <opId> <seq>" and requestSha256 = the digest of its canonical request bytes; src/upgrade-ops.mjs: the
    // terminal of <opId> is ROLLBACK_FAILED and no other operation has a later SUCCEEDED / SUCCEEDED_STILL_PAUSED terminal). T8 pins it.
    static readonly Regex UpgradeHoldReason = new Regex(@"\Aresident-upgrade ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}) [1-9][0-9]{0,2}\z");
    static bool PlainDirectory(string dir) {
        return (File.GetAttributes(dir)&(FileAttributes.Directory|FileAttributes.ReparsePoint))==FileAttributes.Directory;
    }
    static Dictionary<string,object> OpTerminal(string dir) {
        try {
            var terminal=ReadJson(Path.Combine(dir,"900-terminal.json"),65536,null);
            return Renewal.Str(terminal,"kind")=="terminal" ? terminal : null;
        } catch (Exception) { return null; }
    }
    static bool OpTime(Dictionary<string,object> terminal,out DateTimeOffset at) {
        return DateTimeOffset.TryParse(Renewal.Str(terminal,"at"),System.Globalization.CultureInfo.InvariantCulture,System.Globalization.DateTimeStyles.None,out at);
    }
    internal static bool RollbackFailedHold(string root) {
        try {
            var source=Child(ReadJson(Path.Combine(root,"state","PAUSED.json"),65536,null),"source");
            string reason=Renewal.Str(source,"reason");
            var match=reason==null ? null : UpgradeHoldReason.Match(reason);
            if (match==null || !match.Success) return false;
            if (Renewal.Str(source,"requestSha256")!=Renewal.Digest("{\"contract\":\"whimwren.independent-ci.resident-pause/1\",\"reason\":\""+reason+"\"}\n")) return false;
            string opId=match.Groups[1].Value, ops=Path.Combine(root,"upgrade","ops"), dir=Path.Combine(ops,opId);
            if (!PlainDirectory(root) || !PlainDirectory(ops) || !PlainDirectory(dir)) return false;
            var failed=OpTerminal(dir);
            if (failed==null || Renewal.Str(failed,"outcome")!="ROLLBACK_FAILED") return false;
            DateTimeOffset failedAt;
            if (!OpTime(failed,out failedAt)) return true;   // no usable time: any doubt keeps the current fault
            foreach (var other in Directory.GetDirectories(ops)) {
                if (string.Equals(Path.GetFileName(other),opId,StringComparison.Ordinal)) continue;
                var terminal=OpTerminal(other);
                string outcome=Renewal.Str(terminal,"outcome");
                DateTimeOffset when;
                if (terminal!=null && (outcome=="SUCCEEDED" || outcome=="SUCCEEDED_STILL_PAUSED") && OpTime(terminal,out when) && when>failedAt) return false;
            }
            return true;
        } catch (Exception) { return false; }
    }
    internal static bool OwnInstallHold(string root) { return InstallHoldAfterInstall(root) || RollbackFailedHold(root); }
    static bool InstallHoldAfterInstall(string root) {
        try {
            var current=ReadJson(Path.Combine(root,"upgrade","current.json"),65536,null);
            string hash=Renewal.Str(current,"installReceiptSha256");
            if (!NodeProfileV2.Hash(hash)) return false;
            var receipt=ReadJson(Path.Combine(root,"install","install-receipt.json"),262144,hash);
            var paused=ReadJson(Path.Combine(root,"state","PAUSED.json"),65536,null);
            string reason=InstallHoldReason(Renewal.Str(Child(receipt,"installedPackage"),"version"));
            return reason!=null && Renewal.Str(Child(paused,"source"),"reason")==reason;
        } catch (Exception) { return false; }
    }
    static DateTime Date(Dictionary<string,object> value,string key) {
        DateTimeOffset stamp;
        return DateTimeOffset.TryParse(Renewal.Str(value,key),out stamp) ? stamp.UtcDateTime : DateTime.MinValue;
    }
    static Dictionary<string,object> OptionalJson(string path,int max) {
        try { return ReadJson(path,max,null); }
        catch (FileNotFoundException) { return null; }
        catch (DirectoryNotFoundException) { return null; }
    }
    static string OperationDirectory(string delivery, Dictionary<string,object> pointer) {
        var hash=Renewal.Str(pointer,"requestSha256");
        var id=Renewal.Str(pointer,"operationId");
        Renewal.Require(Renewal.Str(pointer,"contract")==ReinstallContract && NodeProfileV2.Hash(hash) && Renewal.Id(id),
            "FLEET_REINSTALL_SUBJECT_CHANGED");
        return Path.Combine(delivery,hash,id);
    }
    static string ClaimPath(string delivery,string operation,string suffix) {
        var claims=Path.Combine(delivery,"claims");
        VerifyDirectory(delivery,claims);
        return Path.Combine(claims,operation+suffix);
    }
    internal sealed class LaunchRequest {
        internal string Operation, Nonce, Directory, Delivery, PointerHash;
        internal Dictionary<string,object> Pending;
    }
    static bool CanIssueReinstallPermit(LaunchRequest request,DateTime now) {
        if (File.Exists(ClaimPath(request.Delivery,request.Operation,".spent.json")) ||
            File.Exists(ClaimPath(request.Delivery,request.Operation,".launched.json"))) return false;
        var prior=OptionalJson(Path.Combine(request.Directory,"launch-permit.json"),4096);
        if (prior==null) return true;
        var expires=Date(prior,"expiresAt");
        string nonce=Renewal.Str(prior,"nonce");
        return Renewal.Str(prior,"contract")==LaunchContract && Renewal.Str(prior,"operationId")==request.Operation &&
            Renewal.Str(prior,"requestSha256")==Renewal.Str(request.Pending,"requestSha256") && Renewal.Id(nonce) && nonce!=request.Nonce &&
            expires!=DateTime.MinValue && expires<=now;
    }
    internal static LaunchRequest ReadReinstallLaunch(string fixtureDelivery=null,DateTime? fixtureNow=null) {
        var delivery=fixtureDelivery ?? DeliveryRoot;
        if (!Directory.Exists(delivery)) return null;
        if (fixtureDelivery==null) CheckDeliveryAcl(delivery);
        var pointerPath=Path.Combine(delivery,"pending.json");
        if (!File.Exists(pointerPath)) return null;
        var raw=ReadReinstallPointer(delivery);
        var pending=Renewal.Object(raw);
        string dir=OperationDirectory(delivery,pending), operation=Renewal.Str(pending,"operationId");
        VerifyDirectory(delivery,dir);
        if (fixtureDelivery==null) CheckDeliveryAcl(dir);
        var request=OptionalJson(ClaimPath(delivery,operation,".launch.json"),4096);
        var nonce=Renewal.Str(request,"nonce");
        var now=fixtureNow ?? DateTime.UtcNow;
        DateTime at=Date(request,"at");
        if (!Renewal.Id(nonce) || Renewal.Str(request,"operationId")!=operation || at>now || at<=now.AddMinutes(-2)) return null;
        var previous=OptionalJson(Path.Combine(dir,"launch-response.json"),4096);
        if (Renewal.Str(previous,"nonce")==nonce) return null;
        var launch=new LaunchRequest { Operation=operation,Nonce=nonce,Directory=dir,Delivery=delivery,
            Pending=pending,PointerHash=Renewal.Digest(raw) };
        return CanIssueReinstallPermit(launch,now) ? launch : null;
    }
    static string ReadReinstallPointer(string delivery) {
        var path=Path.Combine(delivery,"pending.json");
        return delivery==DeliveryRoot ? RenewalFiles.ReadProtected(path,16384,false,null,false) : File.ReadAllText(path);
    }
    // 7ff9b7b6: problems names every mismatch CheckLaunch found (code is the first); one code alone otherwise.
    internal static void RefuseReinstallLaunch(LaunchRequest request,string code,string[] problems=null) {
        SwapBroker.WritePublicRecord(Path.Combine(request.Directory,"launch-response.json"),
            Renewal.Json(new {operationId=request.Operation,nonce=request.Nonce,code=code,problems=problems ?? new[]{code}}));
    }
    // 7ff9b7b6: every mismatch is collected, then refused at once: the subject items first, expiry last (an expired delivery
    // is stale, not changed); the refusal's code is the first, Reasons all of them.
    static Dictionary<string,object> CheckLaunch(string root, LaunchRequest request, Renewal.Connection live, Func<bool> idle, DateTime now) {
        var pending=request.Pending;
        var problems=new List<string>();
        // A check that cannot even be read once an earlier one failed (its input is what failed) is named UNREADABLE:<step>, so the
        // refusal still lists it (1942c168); alone it throws. Either way the refusal's verdict is the same.
        Action<string,Action> check=delegate(string name,Action step) {
            try { step(); }
            catch (BrokerRefusal e) { if (!problems.Contains(e.Code)) problems.Add(e.Code); }
            catch { if (problems.Count==0) throw; problems.Add("UNREADABLE:"+name); }
        };
        check("target",delegate { CheckReinstallTarget(live,Child(pending,"targetFingerprint")); });
        check("binding",delegate { Renewal.Require(live.Node==Renewal.Str(pending,"nodeId") && live.Binding==Renewal.Str(pending,"bindingId") &&
            live.Generation==Renewal.Number(pending,"bindingGeneration") && live.Expires>now,"FLEET_REINSTALL_BINDING_CHANGED"); });
        check("preview",delegate { Renewal.Require(Equals(live.OnDuty,pending["onDuty"]) && Equals(live.FleetTarget["has_other_healthy"],pending["hasPeer"]),
            "FLEET_REINSTALL_PREVIEW_CHANGED"); });
        // 1942c168: the pointer changed since the first read. The Broker renews a delivery in place (same operation, same request, a new
        // expiresAt): that is stale, not changed, and the preflight retries it; only another operation or request is SUBJECT_CHANGED.
        check("pointer",delegate {
            var raw=ReadReinstallPointer(request.Delivery);
            if (Renewal.Digest(raw)==request.PointerHash) return;
            Dictionary<string,object> now_pointer=null;
            try { now_pointer=Renewal.Object(raw); } catch {}
            string operation=Renewal.Str(pending,"operationId"), hash=Renewal.Str(pending,"requestSha256");
            bool renewed=now_pointer!=null && operation!=null && hash!=null && Renewal.Str(now_pointer,"operationId")==operation &&
                Renewal.Str(now_pointer,"requestSha256")==hash;
            throw new BrokerRefusal(renewed ? "FLEET_REINSTALL_DELIVERY_EXPIRED" : "FLEET_REINSTALL_SUBJECT_CHANGED");
        });
        Dictionary<string,object> current=null;
        check("current",delegate {
            current=ReadJson(Path.Combine(root,"upgrade","current.json"),65536,null);
            Renewal.Require(Renewal.Str(current,"installReceiptSha256")==Renewal.Str(pending,"installReceiptSha256") &&
                Renewal.Number(current,"upgradeOrdinal")==Renewal.Number(pending,"upgradeOrdinal"),"FLEET_UPGRADE_ORDINAL_CHANGED"); });
        check("idle",delegate {
            object busy;
            Renewal.Require(live.FleetTarget.TryGetValue("reinstall_busy",out busy) && Equals(busy,false) &&
                idle() && (!File.Exists(Path.Combine(root,"state","PAUSED.json")) || OwnInstallHold(root)),"FLEET_WAITING_FOR_IDLE"); });
        check("expiry",delegate { Renewal.Require(Date(pending,"expiresAt")>now,"FLEET_REINSTALL_DELIVERY_EXPIRED"); });
        if (problems.Count>0) throw new BrokerRefusal(problems[0]) { Reasons=problems.ToArray() };
        return current;
    }
    internal static void AuthorizeReinstallLaunch(string root,LaunchRequest request,Func<Renewal.Connection> probe,
        Func<bool> idle,Func<DateTime> clock,WaitHandle stopped,string ownerSid,Action<string,string> fixtureTask=null) {
        var current=CheckLaunch(root,request,probe(),idle,clock());
        var notice=Path.Combine(root,"broker","responses","reinstall-idle.json");
        string id=Guid.NewGuid().ToString("D");
        long expiresAt=new DateTimeOffset(clock()).ToUnixTimeMilliseconds()+IdleWindowMs;
        SwapBroker.WritePublicRecord(notice,Renewal.Json(new {requestId=id,operationId=request.Operation,expiresAt=expiresAt}));
        try {
            DateTime deadline;
            using (ConfirmIdle(root,id,Child(request.Pending,"targetFingerprint"),clock,stopped,out deadline)) {
                var pending=request.Pending;
                string operatorSid=ReinstallOperator(root,ownerSid,fixtureTask!=null);
                Renewal.Require(operatorSid==Renewal.Str(pending,"operatorSid"),"FLEET_REINSTALL_OPERATOR_REFUSED");
                CheckReinstallEntry(root,request.Delivery,operatorSid,current,fixtureTask);
                CheckLaunch(root,request,probe(),idle,clock());
                var now=clock();
                Renewal.Require(now<deadline && (stopped==null || !stopped.WaitOne(0)),"FLEET_WAITING_FOR_IDLE");
                var expires=now.AddSeconds(5);
                if (deadline<expires) expires=deadline;
                Renewal.Require(CanIssueReinstallPermit(request,now),"FLEET_REINSTALL_ALREADY_CLAIMED");
                string permit=Path.Combine(request.Directory,"launch-permit.json");
                // An expired permit that never reached RunAs can be replaced under a new live idle hold.
                WriteReinstallRecord(permit,Renewal.Json(new { contract=LaunchContract,operationId=request.Operation,nonce=request.Nonce,
                    requestSha256=Renewal.Str(pending,"requestSha256"),bindingId=Renewal.Str(pending,"bindingId"),
                    bindingGeneration=Renewal.Number(pending,"bindingGeneration"),installReceiptSha256=Renewal.Str(pending,"installReceiptSha256"),
                    hasPeer=pending["hasPeer"],expiresAt=Renewal.Stamp(expires) }),true);
                // d81efffe: the permit is the launch. From here on this target never prompts again.
                MarkReinstallTaken(root,Renewal.Str(pending,"requestSha256"));
                string launched=ClaimPath(request.Delivery,request.Operation,".launched.json");
                var elapsed=Stopwatch.StartNew();
                while (clock()<deadline && elapsed.ElapsedMilliseconds<IdleWindowMs) {
                    if (stopped==null) Thread.Sleep(100);
                    else if (stopped.WaitOne(100)) break;
                    var ack=OptionalJson(launched,4096);
                    if (Renewal.Str(ack,"operationId")==request.Operation && Renewal.Str(ack,"nonce")==request.Nonce) break;
                }
            }
        } finally { File.Delete(notice); }
    }
    static void WriteReinstallRecord(string path,string json,bool replace) {
        var tmp=path+"."+Guid.NewGuid().ToString("N");
        try {
            var bytes=Encoding.UTF8.GetBytes(json+"\n");
            using (var stream=new FileStream(tmp,FileMode.CreateNew,FileAccess.Write,FileShare.None,4096,FileOptions.WriteThrough)) {
                stream.Write(bytes,0,bytes.Length);
                stream.Flush(true);
            }
            if (replace && File.Exists(path)) File.Replace(tmp,path,null);
            else File.Move(tmp,path);
        } finally { File.Delete(tmp); }
    }
    static string JournalOperation(Dictionary<string,object> progress) {
        Guid id;
        string operation=Renewal.Str(progress,"maintenanceOperationId") ?? Renewal.Str(progress,"operationId");
        return Guid.TryParseExact(operation,operation!=null && operation.Length==32?"N":"D",out id) ? id.ToString("D") : null;
    }
    internal static void RecoverReinstallResult(string root) {
        if (!File.Exists(LifecycleJournal) || !Directory.Exists(DeliveryRoot)) return;
        CheckDeliveryAcl(DeliveryRoot);
        var pending=OptionalJson(Path.Combine(DeliveryRoot,"pending.json"),16384);
        if (pending==null) return;
        var dir=OperationDirectory(DeliveryRoot,pending);
        VerifyDirectory(DeliveryRoot,dir);
        CheckDeliveryAcl(dir);
        var resultPath=Path.Combine(dir,"result.json");
        var existing=OptionalJson(resultPath,16384);
        if (Renewal.Str(existing,"phase")=="COMPLETE" && Renewal.Id(Renewal.Str(existing,"returnReceiptId"))) return;
        var progress=Renewal.Object(RenewalFiles.ReadProtected(LifecycleJournal,4096,false,null,false));
        var current=Renewal.Object(RenewalFiles.ReadProtected(Path.Combine(root,"upgrade","current.json"),65536,false,null,false));
        RestoreReinstallResult(resultPath,pending,progress,current,DateTime.UtcNow);
    }
    internal static void RestoreReinstallResult(string path,Dictionary<string,object> pending,Dictionary<string,object> progress,
        Dictionary<string,object> current,DateTime now) {
        var proof=Child(progress,"completion");
        var fingerprint=Child(pending,"targetFingerprint");
        var operation=Renewal.Str(pending,"operationId");
        var receipt=Renewal.Str(proof,"receiptSha256");
        var returnReceipt=Renewal.Str(proof,"returnReceiptId");
        var source=Renewal.Str(pending,"sourceSha256");
        if (Renewal.Str(progress,"contract")!="whimwren.fleet.lifecycle-progress/1" || Renewal.Str(progress,"step")!="complete" ||
            Renewal.Str(progress,"mode")!="Reinstall" || JournalOperation(progress)!=operation ||
            Renewal.Str(progress,"archiveSha256")!=Renewal.Str(fingerprint,"archive_sha256") ||
            Renewal.Str(progress,"acceptanceSha256")!=Renewal.Str(fingerprint,"acceptance_sha256") ||
            Renewal.Str(progress,"operatorSid")!=Renewal.Str(pending,"operatorSid") ||
            Renewal.Str(progress,"bindingId")!=Renewal.Str(pending,"bindingId") ||
            Renewal.Number(progress,"bindingGeneration")!=Renewal.Number(pending,"bindingGeneration") ||
            Renewal.Str(proof,"grantId")!=Renewal.Str(pending,"grantId") || Renewal.Str(proof,"nodeId")!=Renewal.Str(pending,"nodeId") ||
            !NodeProfileV2.Hash(source) || Renewal.Str(proof,"sourceSha256")!=source || Renewal.Str(current,"ciSourceManifestSha256")!=source ||
            !NodeProfileV2.Hash(receipt) || receipt!=Renewal.Str(current,"installReceiptSha256") ||
            receipt==Renewal.Str(pending,"installReceiptSha256") || !Renewal.Id(returnReceipt)) return;
        WriteReinstallRecord(path,Renewal.Json(new { contract=ResultContract,operationId=operation,phase="COMPLETE",
            grantId=Renewal.Str(pending,"grantId"),requestSha256=Renewal.Str(pending,"requestSha256"),sourceSha256=source,
            nodeId=Renewal.Str(pending,"nodeId"),bindingGeneration=Renewal.Number(pending,"bindingGeneration"),
            receiptSha256=receipt,returnReceiptId=returnReceipt,at=Renewal.Stamp(now) }),true);
    }
    static bool InstallStillRunning(Dictionary<string,object> result) {
        if (Renewal.Str(result,"phase")!="INSTALLING") return false;
        long pid=Renewal.Number(result,"pid");
        if (pid<=0 || pid>int.MaxValue) return true;
        try { using (var p=Process.GetProcessById((int)pid)) return !p.HasExited && p.StartTime.ToUniversalTime()<=Date(result,"at"); }
        catch (ArgumentException) { return false; } // PID is absent.
        catch { return true; } // Unknown process status retains the assets.
    }
    static bool ExpiredDeliveryClosed(string delivery,Dictionary<string,object> pending,
        Dictionary<string,object> result,DateTime now) {
        if (Date(pending,"expiresAt")>now) return false;
        var id=Renewal.Str(pending,"operationId");
        var claim=OptionalJson(ClaimPath(delivery,id,".json"),4096);
        if (Renewal.Str(claim,"operationId")==id && Renewal.Str(claim,"phase")=="FAILED") return true;
        // A decline whose nonce matches the spent record means no elevated process ran (Win32 1223): the delivery is closed.
        var spent=OptionalJson(ClaimPath(delivery,id,".spent.json"),4096);
        var declined=OptionalJson(ClaimPath(delivery,id,".declined.json"),4096);
        if (Renewal.Id(id) && Renewal.Str(spent,"operationId")==id && Renewal.Str(declined,"operationId")==id &&
            Renewal.Str(spent,"nonce")==Renewal.Str(declined,"nonce") && Renewal.Str(spent,"nonce")!=null) return true;
        if (Renewal.Str(result,"operationId")==id && (Renewal.Str(result,"phase")=="FAILED" || Renewal.Str(result,"phase")=="COMPLETE"))
            return true;
        var probe=OptionalJson(Path.Combine(delivery,"probe.json"),262144);
        var observed=Date(probe,"at");
        object code;
        if (probe==null || !probe.TryGetValue("code",out code) || code!=null || observed>now || observed<=now.AddMinutes(-10)) return false;
        var target=Child(probe,"fleetTarget");
        return Renewal.Str(target,"request_sha256")!=Renewal.Str(pending,"requestSha256") ||
            Renewal.Str(target,"grant_id")!=Renewal.Str(pending,"grantId") ||
            Renewal.Str(probe,"bindingId")!=Renewal.Str(pending,"bindingId") ||
            Renewal.Number(probe,"bindingGeneration")!=Renewal.Number(pending,"bindingGeneration");
    }
    // d81efffe: one target, one launch. The marker is keyed by the target's request SHA, not by a receipt:
    // every reinstall changes the receipt, so a receipt-keyed marker would prompt again for the same bad package.
    static void MarkReinstallTaken(string root,string requestSha) {
        if (!NodeProfileV2.Hash(requestSha)) return;
        var dir=Path.Combine(root,"broker","taken");
        Directory.CreateDirectory(dir);
        var path=Path.Combine(dir,"reinstall-"+requestSha);
        if (!File.Exists(path)) File.WriteAllBytes(path,new byte[]{1});
    }
    // d81efffe: a declined UAC (spent + declined with the same nonce) is this target's last try. Recording the
    // marker here is what stops a new observation from raising another prompt. Only "expired without a click"
    // (no spent/launched marker) may be published again.
    static void MarkDeclinedReinstall(string root,string fixtureDelivery=null) {
        var delivery=fixtureDelivery ?? DeliveryRoot;
        try {
            var pointer=Path.Combine(delivery,"pending.json");
            if (!File.Exists(pointer)) return;
            var pending=ReadJson(pointer,16384,null);
            string id=Renewal.Str(pending,"operationId");
            if (!Renewal.Id(id)) return;
            var spent=OptionalJson(ClaimPath(delivery,id,".spent.json"),4096);
            var declined=OptionalJson(ClaimPath(delivery,id,".declined.json"),4096);
            if (Renewal.Str(spent,"operationId")==id && Renewal.Str(declined,"operationId")==id &&
                Renewal.Str(spent,"nonce")==Renewal.Str(declined,"nonce") && Renewal.Str(spent,"nonce")!=null)
                MarkReinstallTaken(root,Renewal.Str(pending,"requestSha256"));
        } catch { /* A missing delivery or claims directory is not an answer. */ }
    }
    internal static void SweepDeliveredAssets(DateTime now,string fixtureDelivery=null,string fixtureJournal=null,bool underPressure=false) {
        string delivery=fixtureDelivery ?? DeliveryRoot;
        if (!Directory.Exists(delivery)) return;
        if (fixtureDelivery==null) CheckDeliveryAcl(delivery);
        var pending=OptionalJson(Path.Combine(delivery,"pending.json"),16384);
        var journal=fixtureJournal ?? LifecycleJournal;
        Dictionary<string,object> progress=null;
        if (File.Exists(journal)) progress=fixtureDelivery==null
            ? Renewal.Object(RenewalFiles.ReadProtected(journal,4096,false,null,false)) : ReadJson(journal,4096,null);
        foreach (var hashDir in Directory.EnumerateDirectories(delivery).Where(dir=>NodeProfileV2.Hash(Path.GetFileName(dir)))) {
            VerifyDirectory(delivery,hashDir);
            foreach (var dir in Directory.EnumerateDirectories(hashDir).Where(dir=>Renewal.Id(Path.GetFileName(dir)))) {
                var operation=Path.GetFileName(dir);
                if (operation==JournalOperation(progress)) continue;
                VerifyDirectory(delivery,dir);
                if (fixtureDelivery==null) CheckDeliveryAcl(dir);
                var assets=Path.Combine(dir,"assets");
                if (!Directory.Exists(assets) || !underPressure && Directory.GetLastWriteTimeUtc(dir)>now.AddMinutes(-15)) continue;
                var result=OptionalJson(Path.Combine(dir,"result.json"),16384);
                if (InstallStillRunning(result)) continue;
                if (operation==Renewal.Str(pending,"operationId") && !ExpiredDeliveryClosed(delivery,pending,result,now)) continue;
                FileStream preflight=null;
                try {
                    var active=ClaimPath(delivery,operation,".preflight.lock");
                    if (File.Exists(active)) {
                        if ((File.GetAttributes(active)&FileAttributes.ReparsePoint)!=0) continue;
                        preflight=File.Open(active,FileMode.Open,FileAccess.Read,FileShare.None);
                    }
                    VerifyDirectory(delivery,assets);
                    if (fixtureDelivery==null) CheckDeliveryAcl(assets);
                    var files=Directory.GetFileSystemEntries(assets);
                    if (files.Any(item=>(File.GetAttributes(item)&(FileAttributes.Directory|FileAttributes.ReparsePoint))!=0)) continue;
                    foreach (var file in files) File.Delete(file);
                    Directory.Delete(assets,false);
                } catch (IOException) { /* Active or interrupted copy. Try at the next sweep. */ }
                finally { if (preflight!=null) preflight.Dispose(); }
            }
        }
    }

    internal static Dictionary<string,object> PublishReinstall(string root,string id,Dictionary<string,object> request,
        Func<Renewal.Connection> probe,Func<DateTime> clock,Func<string,string,Dictionary<string,object>> assemble,
        WaitHandle stopped,string ownerSid,string fixtureDelivery=null,Action<string,string> fixtureTask=null) {
        string grant=Renewal.Str(request,"grantId"), refusalId=Renewal.Str(request,"refusalId");
        Renewal.Require(Renewal.Id(id) && Renewal.Id(grant) && Renewal.Id(refusalId),"FLEET_BROKER_REQUEST_REFUSED");
        var prior=ReadJson(Path.Combine(root,"broker","responses",refusalId+".json"),16384,null);
        Renewal.Require(Renewal.Str(prior,"requestId")==refusalId && Renewal.Str(prior,"grantId")==grant &&
            Renewal.Str(prior,"status")==NeedsReinstall && Equals(prior["delivered"],false),"FLEET_REINSTALL_REFUSAL_REQUIRED");
        var fingerprint=prior["targetFingerprint"] as Dictionary<string,object>;
        string hash=Renewal.Str(fingerprint,"request_sha256");
        Renewal.Require(NodeProfileV2.Hash(hash) && NodeProfileV2.Hash(Renewal.Str(fingerprint,"acceptance_sha256")),
            "FLEET_REINSTALL_MANIFEST_REQUIRED");
        var live=probe();
        CheckReinstallTarget(live,fingerprint);
        Renewal.Require(Renewal.Id(live.Node) && Renewal.Id(live.Binding) && live.Generation>0 && live.Node==Renewal.Str(prior,"nodeId") &&
            live.Binding==Renewal.Str(prior,"bindingId") && live.Generation==Renewal.Number(prior,"bindingGeneration") &&
            live.Expires>clock(),"FLEET_REINSTALL_BINDING_CHANGED");
        var currentFile=Path.Combine(root,"upgrade","current.json");
        var current=ReadJson(currentFile,65536,null);
        string receipt=Renewal.Str(current,"installReceiptSha256"), resident=Renewal.Str(current,"residentManifestSha256");
        long upgradeOrdinal=Renewal.Number(current,"upgradeOrdinal");
        Renewal.Require(NodeProfileV2.Hash(resident) && NodeProfileV2.Hash(receipt) &&
            receipt==Renewal.Str(prior,"installReceiptSha256") && upgradeOrdinal==Renewal.Number(prior,"upgradeOrdinal"),
            "FLEET_UPGRADE_ORDINAL_CHANGED");
        return PublishCore(root,id,grant,fingerprint,hash,live,probe,clock,assemble,stopped,ownerSid,
            fixtureDelivery ?? DeliveryRoot,fixtureTask,resident,upgradeOrdinal,receipt,true);
    }

    // d81efffe: the shared back half of a reinstall publication. The legacy refusal route and the Broker's own
    // reinstall both end here; prepared carries a run the self path already assembled and verified.
    internal static Dictionary<string,object> PublishCore(string root,string id,string grant,Dictionary<string,object> fingerprint,
        string hash,Renewal.Connection live,Func<Renewal.Connection> probe,Func<DateTime> clock,
        Func<string,string,Dictionary<string,object>> assemble,WaitHandle stopped,string ownerSid,
        string delivery,Action<string,string> fixtureTask,string resident,long upgradeOrdinal,string receipt,
        object reinstall,string preparedRun=null,Dictionary<string,object> prepared=null,bool renewOnly=false) {
        string operatorSid=ReinstallOperator(root,ownerSid,fixtureTask!=null);
        var currentFile=Path.Combine(root,"upgrade","current.json");
        Dictionary<string,object> current=null;
        string pointer=Path.Combine(delivery,"pending.json");
        var previous=File.Exists(pointer) ? ReadJson(pointer,16384,null) : null;
        string operation=Renewal.Str(previous,"operationId");
        bool reuse=prepared==null && Renewal.Id(operation) && Directory.Exists(Path.Combine(delivery,hash,operation,"assets")) &&
            !File.Exists(ClaimPath(delivery,operation,".spent.json")) && !File.Exists(ClaimPath(delivery,operation,".launched.json")) &&
            Renewal.Str(previous,"requestSha256")==hash &&
            Renewal.Str(previous,"installReceiptSha256")==receipt && Renewal.Str(previous,"grantId")==grant &&
            Renewal.Str(previous,"bindingId")==live.Binding && Renewal.Number(previous,"bindingGeneration")==live.Generation &&
            Renewal.Str(previous,"operatorSid")==operatorSid;
        // 7ff9b7b6: renewOnly asks for the reuse branch alone (the same operation, a new expiresAt); null when it does not apply.
        if (!reuse && renewOnly) return null;
        if (!reuse) operation=Guid.NewGuid().ToString("D");
        var subject=Path.Combine(delivery,hash);
        string published=Path.Combine(subject,operation);
        string parent=Path.Combine(root,"broker","fleet-pull");
        Directory.CreateDirectory(parent);
        VerifyDirectory(root,parent);
        string run=prepared!=null ? preparedRun : Path.Combine(parent,Guid.NewGuid().ToString("N").Substring(0,16));
        Dictionary<string,object> staged=previous;
        try {
            if (!reuse) {
                if (prepared==null) {
                    Directory.CreateDirectory(run);
                    File.WriteAllText(Path.Combine(run,"target.json"),Renewal.Json(new { at=Renewal.Stamp(clock()),code=(string)null,
                        onDuty=live.OnDuty,fleetTarget=live.FleetTarget,reinstall=reinstall }));
                    staged=assemble(run,Path.Combine(root,"resident",resident,"src","fleet-assemble-main.mjs"));
                } else staged=prepared;
                if (Renewal.Str(staged,"status")!="FLEET_REINSTALL_VERIFIED") {
                    Directory.Delete(run,true);
                    if (delivery==DeliveryRoot && Renewal.Str(staged,"code")=="FLEET_REINSTALL_DISK_FULL") {
                        try { SweepDeliveredAssets(clock(),underPressure:true); } catch {}
                    }
                    return Answer(root,id,grant,Renewal.Str(staged,"code") ?? "FLEET_REINSTALL_VERIFY_FAILED",null,fingerprint,false);
                }
            }
            var latest=probe();
            CheckReinstallTarget(latest,fingerprint);
            Renewal.Require(latest.Binding==live.Binding && latest.Generation==live.Generation && latest.Node==live.Node &&
                latest.OnDuty==live.OnDuty && Equals(latest.FleetTarget["has_other_healthy"],live.FleetTarget["has_other_healthy"]),
                "FLEET_REINSTALL_SUBJECT_CHANGED");
            DateTime idleDeadline;
            using (var idle=latest.OnDuty ? ConfirmIdle(root,id,fingerprint,clock,stopped,out idleDeadline) : null) {
                current=ReadJson(currentFile,65536,null);
                Renewal.Require(Renewal.Str(current,"installReceiptSha256")==receipt && Renewal.Number(current,"upgradeOrdinal")==upgradeOrdinal,
                    "FLEET_UPGRADE_ORDINAL_CHANGED");
                Renewal.Require(ReinstallOperator(root,ownerSid,fixtureTask!=null)==operatorSid,"FLEET_REINSTALL_OPERATOR_REFUSED");
                CheckReinstallEntry(root,delivery,operatorSid,current,fixtureTask);
                string bootstrap=Renewal.Str(staged,"bootstrapSha256"), source=Renewal.Str(staged,"sourceSha256");
                Renewal.Require(NodeProfileV2.Hash(bootstrap) && NodeProfileV2.Hash(source),"FLEET_REINSTALL_VERIFY_FAILED");
                if (!reuse) {
                    Directory.CreateDirectory(subject);
                    if (delivery==DeliveryRoot) CheckDeliveryAcl(subject);
                    Directory.Move(run,published);
                    if (delivery==DeliveryRoot) AllowDeliveryRead(published,operatorSid);
                }
                if (delivery==DeliveryRoot) CheckDeliveryAcl(published);
                var expiry=clock().AddMinutes(15);
                if (latest.Expires<expiry) expiry=latest.Expires;
                SwapBroker.WritePublicRecord(pointer,Renewal.Json(new { contract=ReinstallContract,operationId=operation,
                    operatorSid=operatorSid,nodeId=latest.Node,bindingId=latest.Binding,bindingGeneration=latest.Generation,upgradeOrdinal=upgradeOrdinal,
                    installReceiptSha256=receipt,grantId=grant,requestSha256=hash,targetFingerprint=fingerprint,
                    bootstrapSha256=bootstrap,sourceSha256=source,onDuty=latest.OnDuty,hasPeer=latest.FleetTarget["has_other_healthy"],
                    expiresAt=Renewal.Stamp(expiry) }));
                return Answer(root,id,grant,null,"FLEET_REINSTALL_PUBLISHED",fingerprint,false);
            }
        } finally { if (!reuse && Directory.Exists(run)) Directory.Delete(run,true); }
    }

    // d81efffe: the signed observation is the whole authority. No resident request, no companion download and no
    // refusal credential are needed: a delisted holder that the server allows to reinstall, while this node is not
    // busy and does not already run the target source, republishes the same delivery the legacy route writes.
    internal static void SelfPublishReinstall(string root,Renewal.Connection live,Func<Renewal.Connection> probe,
        Func<DateTime> clock,Func<string,string,Dictionary<string,object>> assemble,WaitHandle stopped,
        string ownerSid,string fixtureDelivery,Action<string,string> fixtureTask) {
        string delivery=fixtureDelivery ?? DeliveryRoot;
        Dictionary<string,object> outcome;
        try { outcome=TrySelfPublishReinstall(root,live,probe,clock,assemble,stopped,ownerSid,delivery,fixtureTask); }
        catch (BrokerRefusal refusal) { outcome=SelfOutcome(null,null,refusal.Code,null); }
        catch (Exception) { outcome=SelfOutcome(null,null,"FLEET_REINSTALL_SELF_UNCONFIRMED",null); }
        try {
            var dir=Path.Combine(root,"broker","responses");
            Directory.CreateDirectory(dir);
            SwapBroker.WritePublicRecord(Path.Combine(dir,"reinstall-self.json"),Renewal.Json(outcome));
        } catch { /* The record is advisory; the next observation tries again. */ }
    }
    static Dictionary<string,object> SelfOutcome(string hash,string operation,string code,string status) {
        return new Dictionary<string,object>{{"code",code},{"status",status},{"requestSha256",hash},{"operationId",operation}};
    }
    static Dictionary<string,object> TrySelfPublishReinstall(string root,Renewal.Connection live,Func<Renewal.Connection> probe,
        Func<DateTime> clock,Func<string,string,Dictionary<string,object>> assemble,WaitHandle stopped,
        string ownerSid,string delivery,Action<string,string> fixtureTask) {
        var target=live==null ? null : live.FleetTarget;
        object holderValue;
        var holder=target!=null && target.TryGetValue("holder_package",out holderValue) ? holderValue as Dictionary<string,object> : null;
        // 1. Only a delisted holder is a reinstall subject; a healthy node keeps the generic upgrade route.
        if (holder==null || Renewal.Str(holder,"maintenance")!="delisted") return SelfOutcome(null,null,"FLEET_REINSTALL_NOT_DELISTED",null);
        // 2. The server must allow it, no reinstall may be in flight, and the binding must still hold.
        // Neither classification, has_other_healthy nor install_ready decides this: a withdrawn holder with no
        // sibling and no ready install is exactly the node that must be put back. Only the two server flags and
        // the binding's life are read here.
        object eligible,busy;
        if (!target.TryGetValue("reinstall_eligible",out eligible) || !object.Equals(eligible,true)) return SelfOutcome(null,null,"FLEET_REINSTALL_NOT_ELIGIBLE",null);
        if (!target.TryGetValue("reinstall_busy",out busy) || !object.Equals(busy,false)) return SelfOutcome(null,null,"FLEET_REINSTALL_BUSY",null);
        if (live.Expires<=clock()) return SelfOutcome(null,null,"FLEET_REINSTALL_BINDING_EXPIRED",null);
        var fingerprint=new Dictionary<string,object>();
        foreach (var field in TargetFields) fingerprint[field]=Renewal.Str(target,field);
        string hash=Renewal.Str(target,"request_sha256");
        Renewal.Require(NodeProfileV2.Hash(hash),"FLEET_REINSTALL_MANIFEST_REQUIRED");
        // 3. current.json bounds the delivery and names the installed source.
        var currentFile=Path.Combine(root,"upgrade","current.json");
        var current=ReadJson(currentFile,65536,null);
        string receipt=Renewal.Str(current,"installReceiptSha256"), resident=Renewal.Str(current,"residentManifestSha256");
        long upgradeOrdinal=Renewal.Number(current,"upgradeOrdinal");
        Renewal.Require(NodeProfileV2.Hash(resident) && NodeProfileV2.Hash(receipt) && upgradeOrdinal>0,"FLEET_UPGRADE_ORDINAL_CHANGED");
        // 5. One launch or one decline per target; only "expired without a click" may be published again.
        if (File.Exists(Path.Combine(root,"broker","taken","reinstall-"+hash))) return SelfOutcome(hash,null,"FLEET_REINSTALL_ALREADY_TAKEN",null);
        // 4. An unexpired, unclaimed pending for this same target is already the delivery.
        string pointer=Path.Combine(delivery,"pending.json");
        var previous=File.Exists(pointer) ? ReadJson(pointer,16384,null) : null;
        string operation=Renewal.Str(previous,"operationId");
        if (Renewal.Id(operation) && Renewal.Str(previous,"requestSha256")==hash) {
            bool spent=File.Exists(ClaimPath(delivery,operation,".spent.json"));
            bool launched=File.Exists(ClaimPath(delivery,operation,".launched.json"));
            var result=OptionalJson(Path.Combine(delivery,hash,operation,"result.json"),16384);
            bool expired=Date(previous,"expiresAt")<=clock();
            if (!spent && !launched) {
                if (!expired) return SelfOutcome(hash,operation,"FLEET_REINSTALL_PENDING",null);
                // 7ff9b7b6: an expired delivery nobody closed is stale, not taken: the same operation is published again with a
                // new expiresAt (PublishCore's reuse branch), so a retried preflight finds it live. No reuse: published anew below.
                if (!ExpiredDeliveryClosed(delivery,previous,result,clock())) {
                    var renewed=PublishCore(root,Guid.NewGuid().ToString("D"),Renewal.Str(target,"grant_id"),fingerprint,hash,live,
                        probe,clock,assemble,stopped,ownerSid,delivery,fixtureTask,resident,upgradeOrdinal,receipt,"self",null,null,true);
                    if (renewed!=null) return SelfOutcome(hash,Renewal.Str(renewed,"code")==null ? operation : null,
                        Renewal.Str(renewed,"code"),Renewal.Str(renewed,"status"));
                }
            }
        }
        // d81efffe 3.2: the cache holds the current target only; an older target's bytes are never read again.
        var cacheRoot=Path.Combine(root,"broker","fleet-pull","cache");
        if (Directory.Exists(cacheRoot)) {
            VerifyDirectory(root,cacheRoot);
            foreach (var stale in Directory.GetDirectories(cacheRoot))
                if (!string.Equals(Path.GetFileName(stale),hash,StringComparison.OrdinalIgnoreCase))
                    try { Directory.Delete(stale,true); } catch { /* Retried on the next observation. */ }
        }
        string operatorSid=ReinstallOperator(root,ownerSid,fixtureTask!=null);
        string parent=Path.Combine(root,"broker","fleet-pull");
        Directory.CreateDirectory(parent);
        VerifyDirectory(root,parent);
        string run=Path.Combine(parent,Guid.NewGuid().ToString("N").Substring(0,16));
        try {
            Directory.CreateDirectory(run);
            File.WriteAllText(Path.Combine(run,"target.json"),Renewal.Json(new { at=Renewal.Stamp(clock()),code=(string)null,
                onDuty=live.OnDuty,fleetTarget=target,reinstall="self" }));
            var staged=assemble(run,Path.Combine(root,"resident",resident,"src","fleet-assemble-main.mjs"));
            if (Renewal.Str(staged,"status")!="FLEET_REINSTALL_VERIFIED")
                return SelfOutcome(hash,null,Renewal.Str(staged,"code") ?? "FLEET_REINSTALL_VERIFY_FAILED",Renewal.Str(staged,"status"));
            string source=Renewal.Str(staged,"sourceSha256");
            Renewal.Require(NodeProfileV2.Hash(source),"FLEET_REINSTALL_VERIFY_FAILED");
            // The signed request names the source. Same source as installed: nothing to do.
            if (source==Renewal.Str(current,"ciSourceManifestSha256")) return SelfOutcome(hash,null,AlreadyCurrent,"ALREADY_CURRENT");
            var answer=PublishCore(root,Guid.NewGuid().ToString("D"),Renewal.Str(target,"grant_id"),fingerprint,hash,live,
                probe,clock,assemble,stopped,ownerSid,delivery,fixtureTask,resident,upgradeOrdinal,receipt,"self",run,staged);
            // Report the delivery a reader can find, not this call's internal request id.
            string published=Renewal.Str(answer,"code")==null ? Renewal.Str(OptionalJson(pointer,16384),"operationId") : null;
            return SelfOutcome(hash,published,Renewal.Str(answer,"code"),Renewal.Str(answer,"status"));
        } finally { if (Directory.Exists(run)) Directory.Delete(run,true); }
    }
}

// Both production adapters below are fixed by the installation. The resident can select only a lane.
// 节点安装事实（任务 25282558，PLAN-ringwalk §2）：观测线程每轮调一次 Start，用已装 runtime\node.exe 跑已装的 src/fleet-facts.mjs
// （collectFleetFacts，以本服务 LocalSystem 身份）；子进程的一行 JSON 由回收线程原子写到 state\fleet-facts.json，伴随进程随心跳带上。
// 不等子进程：上一轮的采集到这一轮还没完，就关掉它的作业对象结束它，轮次节拍就是它的时限，不另设。任何一步失败都只是这一轮不写，
// 伴随进程读到缺失或过期（15 分钟）的事实就不带 fleet_facts。Start 从不抛，不挡 Broker 别的职责。
internal static class FleetFacts {
    internal const string Entry="src/fleet-facts.mjs", Lifecycle="rollout/fleet/package-lifecycle.ps1";
    internal const string Contract="clued.independent-ci.fleet-facts/1";
    // 与伴随进程读这份文件的上限一致（fleet-facts.mjs READ_LIMIT、Renewal.Object 的 MaxJsonLength）。
    const int MaxBytes=262144;
    // 子进程从标准输入读这段 ES 模块。参数：ciRoot、入口、生命周期脚本（空串＝清单里没有，探针各节记 LIFECYCLE_NOT_INSTALLED）、
    // operation.json 所在目录、探针临时目录。
    const string Script=
        "import { pathToFileURL } from 'node:url';\n"+
        "const [ciRoot, entry, lifecycle, journalRoot, tempDir] = process.argv.slice(2);\n"+
        "const { collectFleetFacts, powershellProbe } = await import(pathToFileURL(entry).href);\n"+
        "const missing = async () => { throw Object.assign(new Error('LIFECYCLE_NOT_INSTALLED'), { code: 'LIFECYCLE_NOT_INSTALLED' }); };\n"+
        "const facts = await collectFleetFacts({ ciRoot, journalRoot, lifecycle, runProbe: lifecycle ? powershellProbe({ tempDir }) : missing });\n"+
        "process.stdout.write(JSON.stringify(facts) + '\\n');\n";
    static readonly object gate=new object();
    static IntPtr job=IntPtr.Zero;
    static long round;
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr security, IntPtr name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] info, int length);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

    // root：resident 根；readProtected：读已装清单（生产 RenewalFiles.ReadProtected）。返回这一轮的回收线程（起不来是 null）。
    internal static Thread Start(string root,string runtime,string journalRoot,string tempDir,Func<string,string> readProtected) {
        try {
            lock(gate) {
                long mine=++round;
                if (job!=IntPtr.Zero) { CloseHandle(job); job=IntPtr.Zero; } // KILL_ON_JOB_CLOSE：结束上一轮还没完的采集
                string manifest=readProtected(Path.Combine(root,@"config\resident-installed-manifest.json"));
                string installed=Path.Combine(root,"resident",Renewal.Digest(manifest));
                string entry=Installed(manifest,installed,Entry);
                bool listed=Renewal.List(Renewal.Object(manifest),"files").Cast<Dictionary<string,object>>()
                    .Any(row=>Renewal.Str(row,"path")==Lifecycle);
                string lifecycle=listed ? Installed(manifest,installed,Lifecycle) : "";
                var start=new ProcessStartInfo(runtime,"--input-type=module - "+Quote(Path.GetDirectoryName(root))+" "+Quote(entry)+" "+
                    Quote(lifecycle)+" "+Quote(journalRoot)+" "+Quote(tempDir)) {
                    WorkingDirectory=installed, UseShellExecute=false, CreateNoWindow=true,
                    RedirectStandardInput=true, RedirectStandardOutput=true, RedirectStandardError=true, StandardOutputEncoding=Encoding.UTF8
                };
                var env=start.EnvironmentVariables;
                env.Clear();
                string windows=Environment.GetFolderPath(Environment.SpecialFolder.Windows);
                env["SystemRoot"]=windows; env["WINDIR"]=windows; env["PATH"]=Environment.SystemDirectory;
                env["TEMP"]=env["TMP"]=tempDir.TrimEnd('\\');
                IntPtr created=CreateJobObjectW(IntPtr.Zero,IntPtr.Zero);
                if (created==IntPtr.Zero) return null;
                var limits=new byte[IntPtr.Size==8 ? 144 : 112];
                limits[17]=0x20; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE at offset 16
                if (!SetInformationJobObject(created,9,limits,limits.Length)) { CloseHandle(created); return null; }
                Process child;
                try { child=Process.Start(start); } catch { CloseHandle(created); throw; }
                if (!AssignProcessToJobObject(created,child.Handle)) {
                    try { child.Kill(); } catch { }
                    child.Dispose(); CloseHandle(created); return null;
                }
                job=created;
                var output=child.StandardOutput.ReadToEndAsync();
                child.BeginErrorReadLine();
                child.StandardInput.Write(Script);
                child.StandardInput.Close();
                string target=Path.Combine(root,"state","fleet-facts.json");
                var reaper=new Thread(() => Reap(child,output,mine,target)) { IsBackground=true };
                reaper.Start();
                return reaper;
            }
        } catch (BrokerRefusal refusal) {
            // 已装文件与清单行摘要不符：不采，但把原因写成合契约的失败记录，发布门读到 INVENTORY_UNREADABLE:FLEET_FACTS_SOURCE_CHANGED，不是过期后的 NO_FACTS（fail-closed）。
            if (refusal.Code==SourceChanged) WriteSourceChanged(root);
            return null;
        } catch { return null; } // 这一轮不采：清单、入口或子进程起不来
    }
    internal const string SourceChanged="FLEET_FACTS_SOURCE_CHANGED";
    static readonly string[] Sections={"inventory","hive","profileVhdx","companionAccount","profilePin","hiveLoaded","upgrade","ownership","install","keptRoots","progress","readNode"};
    // collectorVersion 与 fleet-facts.mjs FLEET_FACTS_COLLECTOR_VERSION 同值（伴随进程的读法按它核）。
    static void WriteSourceChanged(string root) {
        try {
            var record=new Dictionary<string,object>{{"contract",Contract},{"collectorVersion",2},
                {"observedAt",DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'",System.Globalization.CultureInfo.InvariantCulture)},{"nodeId",null}};
            foreach (string section in Sections) record[section]=new Dictionary<string,object>{{"ok",false},{"code",SourceChanged}};
            lock(gate) {
                SwapBroker.WritePublicRecord(Path.Combine(root,"state","fleet-facts.json"),new JavaScriptSerializer().Serialize(record));
            }
        } catch { /* 写不出就是这一轮不写 */ }
    }
    static string Installed(string manifest,string installed,string relative) {
        var row=SwapBroker.FleetManifestEntry(manifest,relative);
        string file=Path.Combine(installed,relative.Replace('/','\\'));
        Renewal.Require(SwapBroker.ShaFile(file)==Renewal.Str(row,"sha256"),"FLEET_FACTS_SOURCE_CHANGED");
        return file;
    }
    static string Quote(string value) { return "\""+value.TrimEnd('\\')+"\""; }
    static void Reap(Process child,System.Threading.Tasks.Task<string> output,long mine,string target) {
        try {
            using (child) {
                child.WaitForExit();
                string text=output.Result;
                lock(gate) {
                    if (mine!=round) return; // 已被下一轮取代：它的作业对象由下一轮持有
                    if (job!=IntPtr.Zero) { CloseHandle(job); job=IntPtr.Zero; }
                    if (child.ExitCode!=0) return;
                    string line=text.TrimEnd('\r','\n');
                    if (line.Length==0 || line.IndexOfAny(new[]{'\r','\n'})>=0 || Renewal.Utf8.GetByteCount(line)>MaxBytes) return;
                    if (Renewal.Str(Renewal.Object(line),"contract")!=Contract) return;
                    SwapBroker.WritePublicRecord(target,line);
                }
            }
        } catch { /* 这一轮不写 */ }
    }
}

internal static class Renewal
{
    internal sealed class Connection {
        public string Project, Node, Binding, Receipt, Outcome, ConfirmationId, EffectiveAt;
        public bool OnDuty;
        public long Generation;
        public DateTime Expires;
        public DateTime? WindowOpens;
        public Dictionary<string,object> FleetTarget;
        public string WindowStamp { get { return WindowOpens.HasValue ? Stamp(WindowOpens.Value) : null; } }
    }
    internal sealed class Context {
        public string Kind, Identity, Fingerprint, BaselineBinding, BaselinePin;
    }
    // 两次投递的正文都只有 kind。常驻确认待命且排空后才回投此编号，过期或 Broker 重启须重新探询。
    internal sealed class StandbyConfirmation {
        string id, project, node, binding, hash;
        long generation;
        DateTime until;
        internal bool Confirm(string requestId, Connection old, string currentHash, DateTime now) {
            bool confirmed = id != null && requestId == id && now < until && project == old.Project &&
                node == old.Node && binding == old.Binding && generation == old.Generation && hash == currentHash;
            id = null;
            if (confirmed) return true;
            id = Guid.NewGuid().ToString("D");
            project = old.Project; node = old.Node; binding = old.Binding; generation = old.Generation;
            hash = currentHash; until = now.AddMinutes(2);
            old.Outcome = "confirm-standby"; old.ConfirmationId = id;
            return false;
        }
    }
    internal sealed class Intent {
        public string Kind, Identity, Fingerprint, Project, Node, Binding, OldHash, Token, Previous, At;
        public long Generation;
        public string Receipt;
    }
    internal abstract class Store {
        public abstract string Read(string slot);
        public abstract void Put(string slot, string value);
        public virtual void Place(string record,string token,string oldRecord,string oldToken) {
            if(record!=null && oldRecord!=record) Put("record",record);
            if(oldToken!=token) Put("token",token);
        }
        public abstract void ClearIntent();
    }
    internal static readonly UTF8Encoding Utf8 = new UTF8Encoding(false,true);
    internal static string Digest(string value) { return NodeProfileV2.HashBytes(Utf8.GetBytes(value)); }
    internal static string Pin(string token) { return Digest("clued.independent-ci.ci-binding-pin/1\0" + token); }
    internal static string Base64Url(byte[] bytes) { return Convert.ToBase64String(bytes).TrimEnd('=').Replace('+','-').Replace('/','_'); }
    internal static bool Id(string value) { Guid g; return value != null && Guid.TryParseExact(value,"D",out g) && value == g.ToString("D") && g != Guid.Empty; }
    internal static void Require(bool ok, string code) { if (!ok) throw new BrokerRefusal(code); }
    internal static string Stamp(DateTime t) { return t.ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'",System.Globalization.CultureInfo.InvariantCulture); }
    static string NewToken() {
        var bytes = new byte[32];
        try { using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(bytes); return "whimwren_bnd_" + Base64Url(bytes); }
        finally { Array.Clear(bytes,0,bytes.Length); }
    }
    internal static string MatchKind(byte[] raw) {
        // A single literal field. Refuse duplicate keys before JavaScriptSerializer could collapse them.
        var m = Regex.Match(Encoding.UTF8.GetString(raw), @"\A[ \t\r\n]*\{[ \t\r\n]*""kind""[ \t\r\n]*:[ \t\r\n]*""(ci|upgrade)""[ \t\r\n]*\}[ \t\r\n]*\z");
        return m.Success ? m.Groups[1].Value : null;
    }
    internal static string FileAccessObservation(string path) {
        try { using(File.Open(path,FileMode.Open,FileAccess.Read,FileShare.Read)) return "OPEN"; }
        catch(FileNotFoundException) { return "ABSENT"; }
        catch(DirectoryNotFoundException) { return "ABSENT"; }
        catch(UnauthorizedAccessException) { return "DENIED"; }
        catch(IOException) { return "UNKNOWN"; }
        catch(System.Security.SecurityException) { return "UNKNOWN"; }
    }
    internal static string Token(string raw) {
        string t = raw == null ? "" : raw.Trim(' ','\t','\n','\r','\v','\f');
        Require(Regex.IsMatch(t,@"\A(?:clued|whimwren)_bnd_[a-zA-Z0-9_-]{8,480}\z"),"RENEW_CURRENT_TOKEN_REFUSED");
        return t;
    }
    internal static string Json(object value) { return new JavaScriptSerializer().Serialize(value); }
    internal static Dictionary<string,object> Object(string text) {
        var serializer=new JavaScriptSerializer { MaxJsonLength=262144, RecursionLimit=24 };
        var value=serializer.Deserialize<Dictionary<string,object>>(text);
        Require(value!=null,"RENEW_DOCUMENT_REFUSED");
        // The Framework decoder accepts duplicate members. Count decoded property names in each object.
        var objects=new Stack<HashSet<string>>();
        for(int i=0;i<text.Length;i++) {
            char ch=text[i];
            if(ch=='{') objects.Push(new HashSet<string>(StringComparer.Ordinal));
            else if(ch=='}') objects.Pop();
            else if(ch=='"') {
                int start=i;
                while(++i<text.Length && text[i]!='"') if(text[i]=='\\') i++;
                int next=i+1;while(next<text.Length && char.IsWhiteSpace(text[next])) next++;
                if(next<text.Length && text[next]==':')
                    Require(objects.Peek().Add(serializer.Deserialize<string>(text.Substring(start,i-start+1))),"RENEW_DOCUMENT_REFUSED");
            } else if(ch=='\'') throw new BrokerRefusal("RENEW_DOCUMENT_REFUSED");
        }
        return value;
    }
    internal static string Str(Dictionary<string,object> d, string k) {
        object v; return d != null && d.TryGetValue(k,out v) ? v as string : null;
    }
    internal static System.Collections.IList List(Dictionary<string,object> d,string k) {
        object v; return d.TryGetValue(k,out v) ? v as System.Collections.IList : null;
    }
    internal static long Number(Dictionary<string,object> d,string k) {
        object n; if(d==null || !d.TryGetValue(k,out n) || !(n is int || n is long)) return -1;
        long value=Convert.ToInt64(n);return value<=9007199254740991L ? value : -1;
    }
    internal static DateTime Expires(string text) {
        DateTimeOffset d;
        Require(text != null && Regex.IsMatch(text,@"\A\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?(?:Z|[+-]\d\d:\d\d)\z"),"RENEW_CONNECTION_MISMATCH");
        if(!DateTimeOffset.TryParse(text,System.Globalization.CultureInfo.InvariantCulture,System.Globalization.DateTimeStyles.None,out d))
            throw new BrokerRefusal("RENEW_CONNECTION_MISMATCH");
        return d.UtcDateTime;
    }

    static bool WindowOpen(Connection old,DateTime now) {
        Require(old.WindowOpens.HasValue && old.WindowOpens.Value<=old.Expires,"RENEW_CONNECTION_MISMATCH");
        return now>=old.WindowOpens.Value;
    }
    internal static void ValidateCurrentCi(Context ctx,Connection old,string actual,string record) {
        if(record != null) {
            var previous=Object(record);
            var sorted=new SortedDictionary<string,object>(previous,StringComparer.Ordinal);
            Require(previous.Count==8 && previous.ContainsKey("previousSha256") && Json(sorted)==record &&
                (previous["previousSha256"]==null || NodeProfileV2.Hash(Str(previous,"previousSha256"))) &&
                Id(Str(previous,"rebindReceiptId")) && Stamp(Expires(Str(previous,"activatedAt")))==Str(previous,"activatedAt") &&
                Str(previous,"contract")=="whimwren.independent-ci.ci-connection/1" && Str(previous,"baseNodeIdentitySha256")==ctx.Identity &&
                Str(previous,"bindingId")==old.Binding && Number(previous,"bindingGeneration")==old.Generation && Str(previous,"tokenPinSha256")==Pin(actual),
                "RENEW_CURRENT_TOKEN_REFUSED");
        } else if(ctx.BaselineBinding!=null) {
            Require(old.Binding==ctx.BaselineBinding && Pin(actual)==ctx.BaselinePin,"RENEW_CURRENT_TOKEN_REFUSED");
        }
    }

    internal static Connection Run(Context ctx, Store store, Func<DateTime> clock, Func<string,Connection> probe,
        Func<Intent,string,Connection> renew, Action<string,Connection> verify, Func<Connection,string,bool> prepareCi,
        Func<Intent,string,Connection> recover=null)
    {
        string raw = store.Read("intent");
        string originalToken=store.Read("token");
        string actual = raw==null ? Token(originalToken) : originalToken.Trim();
        string record = store.Read("record");
        string recordHash = record == null ? null : Digest(record);
        string currentHash = Digest(actual);
        Intent intent;
        Connection next=null;
        if (raw == null) {
            var old = probe(currentHash);
            Require(Id(old.Project) && Id(old.Node) && Id(old.Binding) && old.Generation > 0,"RENEW_CONNECTION_MISMATCH");
            if(ctx.Kind == "ci") ValidateCurrentCi(ctx,old,actual,record);
            if(!WindowOpen(old,clock())) return old;
            if (ctx.Kind == "ci" && !prepareCi(old,currentHash)) return old;
            intent = new Intent { Kind=ctx.Kind, Identity=ctx.Identity, Project=old.Project, Fingerprint=ctx.Fingerprint,
                Node=old.Node, Binding=old.Binding, Generation=old.Generation, OldHash=currentHash,
                Token=NewToken(), Previous=recordHash, At=Stamp(clock()) };
            // The only copy enabling recovery after the server commits must reach durable storage first.
            raw=Json(intent);
            store.Put("intent",raw);
        } else {
            intent = new JavaScriptSerializer().Deserialize<Intent>(raw);
            Require(intent!=null && intent.Kind==ctx.Kind && intent.Identity==ctx.Identity && intent.Fingerprint==ctx.Fingerprint &&
                Id(intent.Project) && Id(intent.Node) && Id(intent.Binding) && intent.Generation>0 && NodeProfileV2.Hash(intent.OldHash) &&
                (intent.Previous==null || NodeProfileV2.Hash(intent.Previous)) && Stamp(Expires(intent.At))==intent.At &&
                Token(intent.Token)==intent.Token && (intent.Receipt==null || Id(intent.Receipt)),"RENEW_INTENT_CHANGED");
            // The staged random value identifies this attempt. An authenticated successor can finish a
            // lost reply or partial placement even when the old proof can no longer be replayed.
            try { next=recover==null ? probe(Digest(intent.Token)) : recover(intent,Digest(intent.Token)); }
            catch(BrokerRefusal e) { if(e.Code!="RENEW_PROOF_REFUSED") throw; }
            if(next==null) {
                Require(intent.Receipt==null,"RENEW_INTENT_CHANGED");
                Require(currentHash==intent.OldHash && recordHash==intent.Previous,"RENEW_INTENT_CHANGED");
                Connection old=null;
                try { old=probe(intent.OldHash); }
                catch(BrokerRefusal refusal) {
                    // D1 found immutable history for the old binding. Only replaying the exact
                    // staged replacement distinguishes a superseded attempt from an unusable successor.
                    if(refusal.Code!="RENEW_REPLACEMENT_UNUSABLE") throw;
                }
                if(old!=null) {
                    Require(old.Project==intent.Project && old.Node==intent.Node && old.Binding==intent.Binding &&
                        old.Generation==intent.Generation,"RENEW_INTENT_CHANGED");
                    if(!WindowOpen(old,clock()) || (ctx.Kind=="ci" && !prepareCi(old,currentHash))) return old;
                }
            }
        }
        string nextHash=Digest(intent.Token);
        bool recovered=next!=null;
        if(!recovered) {
            try { next=renew(intent,nextHash); }
            catch(BrokerRefusal e) {
                // Only this synchronous replacement used the hashes and generation in raw.
                // Discovery, verification and yield refusals never enter this handler.
                if(e.ConfirmedNotRenewed && store.Read("intent")==raw) store.ClearIntent();
                throw;
            }
        }
        Require(next.Project==intent.Project && next.Node==intent.Node && Id(next.Binding) && next.Binding!=intent.Binding &&
            next.Generation==intent.Generation+1 && next.Expires>clock(),"RENEW_CONNECTION_MISMATCH");
        if(recovered && ctx.Kind=="upgrade" && next.Receipt==null) next.Receipt=intent.Receipt;
        Require(Id(next.Receipt) || (recovered && ctx.Kind=="upgrade" && next.Receipt==null),"RENEW_CONNECTION_MISMATCH");
        Require(intent.Receipt==null || intent.Receipt==next.Receipt,"RENEW_CONNECTION_MISMATCH");
        verify(nextHash,next);
        if(ctx.Kind=="upgrade" && intent.Receipt==null && next.Receipt!=null) {
            // Discovery has no upgrade receipt in D1. Retain a received receipt across subsequent disk faults.
            intent.Receipt=next.Receipt;
            store.Put("intent",Json(intent));
        }
        string nextRecord=null;
        if(ctx.Kind=="ci") {
            nextRecord=Json(new SortedDictionary<string,object>(StringComparer.Ordinal) {
                {"contract","whimwren.independent-ci.ci-connection/1"},{"activatedAt",intent.At},{"baseNodeIdentitySha256",ctx.Identity},
                {"bindingGeneration",next.Generation},{"bindingId",next.Binding},{"previousSha256",intent.Previous},
                {"rebindReceiptId",next.Receipt},{"tokenPinSha256",Pin(intent.Token)}
            });
        } else {
            nextRecord=Json(new SortedDictionary<string,object>(StringComparer.Ordinal) {
                {"contract","whimwren.independent-ci.upgrade-connection/1"},{"baseNodeIdentitySha256",ctx.Identity},
                {"bindingGeneration",next.Generation},{"bindingId",next.Binding},{"receiptId",next.Receipt},{"tokenPinSha256",Pin(intent.Token)}
            });
        }
        // The old binding is already revoked. A failed rename, readback or journal removal
        // leaves a recoverable prefix of the new files; never republish the old bytes.
        store.Place(nextRecord,intent.Token,record,originalToken);
        Require(store.Read("token")==intent.Token && store.Read("record")==nextRecord,"RENEW_READBACK_FAILED");
        store.ClearIntent();
        return next;
    }
}

internal sealed class RenewalKey : IDisposable
{
    readonly CngKey key;
    internal readonly string Fingerprint, Provider;
    // The public key's coordinates (base64url): the runner JIT request carries the public JWK, the renewal only its fingerprint.
    internal readonly string X, Y;

    sealed class SelfCheckFailure {
        internal string Step="open", Reason;
        internal int? SignStatus, HResult;
        internal readonly List<object> Attempts=new List<object>();

        internal void Attempt(string provider, int? error) {
            Attempts.Add(new {
                provider=provider==RenewalKeyAccessV2.Providers[0]?"tpm":"software",
                hresult=error.HasValue?RenewalKeyAccessV2.FormatHResult(error.Value):null
            });
        }
        internal Dictionary<string,object> Record() {
            var record=new Dictionary<string,object>{{"step",Step},{"attempts",Attempts}};
            if(Reason!=null) record["reason"]=Reason;
            if(SignStatus.HasValue) record["signStatus"]=RenewalKeyAccessV2.FormatHResult(SignStatus.Value);
            if(HResult.HasValue) record["hresult"]=RenewalKeyAccessV2.FormatHResult(HResult.Value);
            return record;
        }
    }

    RenewalKey(CngKey value, string provider, SelfCheckFailure failure) {
        key=value; Provider=provider;
        if(failure!=null) failure.Reason="machine-key";
        bool isMachineKey=key.IsMachineKey;
        if(isMachineKey && failure!=null) failure.Reason="export-policy";
        var exportPolicy=isMachineKey?key.ExportPolicy:CngExportPolicies.None;
        bool readBlob=isMachineKey && exportPolicy==CngExportPolicies.None;
        if(readBlob && failure!=null) failure.Reason="public-blob";
        var blob=readBlob?ReadPublicBlob(key):null;
        string reason=Admit(isMachineKey,exportPolicy,blob);
        if(failure!=null) failure.Reason=reason;
        Renewal.Require(reason==null,"RENEW_IDENTITY_KEY_UNAVAILABLE");
        var x=new byte[32];var y=new byte[32];Array.Copy(blob,8,x,0,32);Array.Copy(blob,40,y,0,32);
        X=Renewal.Base64Url(x);Y=Renewal.Base64Url(y);
        Fingerprint=FingerprintOf(X,Y);
    }
    internal static string FingerprintOf(string x,string y) {
        return Renewal.Digest("{\"crv\":\"P-256\",\"kty\":\"EC\",\"x\":\""+x+"\",\"y\":\""+y+"\"}");
    }

    internal static byte[] ReadPublicBlob(CngKey key) {
        return key.Export(CngKeyBlobFormat.EccPublicBlob);
    }

    internal static string Admit(bool isMachineKey, CngExportPolicies exportPolicy, byte[] publicBlob) {
        if(!isMachineKey) return "machine-key";
        if(exportPolicy!=CngExportPolicies.None) return "export-policy";
        // BCRYPT_ECDSA_PUBLIC_P256_MAGIC identifies both the curve and the signing purpose.
        return publicBlob!=null && publicBlob.Length==72 && BitConverter.ToUInt32(publicBlob,0)==0x31534345 &&
            BitConverter.ToUInt32(publicBlob,4)==32 ? null : "public-blob";
    }

    internal static Dictionary<string,object> SelfCheck(Func<string> identify, Action checkReceipt, Func<string,CngKey> open=null) {
        string sid=null, provider=null;
        var failure=new SelfCheckFailure();
        try {
            sid=identify();
            if(sid=="S-1-5-18") {
                using(var key=Open(open ?? OpenProvider,failure)) {
                    failure.Step="active-receipt";
                    checkReceipt();
                    key.Sign("whimwren.ci.renew-key-selfcheck/1",failure);
                    provider=key.Provider;
                }
            }
        } catch(BrokerRefusal) { }
        catch(Exception e) { failure.HResult=e.HResult; }
        return new Dictionary<string,object> {
            {"at",Renewal.Stamp(DateTime.UtcNow)},{"sid",sid},{"provider",provider},
            {"code",provider==null?"RENEW_IDENTITY_KEY_UNAVAILABLE":null},
            {"failure",provider==null?failure.Record():null}
        };
    }

    static CngKey OpenProvider(string provider) {
        return CngKey.Open(RenewalKeyAccessV2.Name,new CngProvider(provider),RenewalKeyAccessV2.Flags);
    }
    internal static RenewalKey Open() { return Open(OpenProvider,null); }
    static RenewalKey Open(Func<string,CngKey> open, SelfCheckFailure failure) {
        foreach(string provider in RenewalKeyAccessV2.Providers) {
            CngKey key;
            try { key=open(provider); }
            catch(CryptographicException e) {
                if(failure!=null) failure.Attempt(provider,e.HResult);
                if(RenewalKeyAccessV2.Absent(e.HResult)) continue;
                break;
            }
            catch(Exception e) {
                if(failure!=null) failure.Attempt(provider,e.HResult);
                throw;
            }
            if(failure!=null) {
                failure.Attempt(provider,null);
                failure.Step="admit";
            }
            try { return new RenewalKey(key,provider,failure); }
            catch(Exception e) {
                if(failure!=null && !(e is BrokerRefusal)) failure.HResult=e.HResult;
                key.Dispose();
                break;
            }
        }
        throw new BrokerRefusal("RENEW_IDENTITY_KEY_UNAVAILABLE");
    }

    [DllImport("ncrypt.dll")]
    static extern int NCryptSignHash(Microsoft.Win32.SafeHandles.SafeNCryptKeyHandle key,IntPtr padding,
        byte[] digest,int size,byte[] signature,int capacity,out int used,int flags);
    internal static byte[] SignatureHash(string canonical) {
        using(var sha=SHA256.Create()) return sha.ComputeHash(Renewal.Utf8.GetBytes(canonical));
    }
    internal string Sign(string canonical) { return Sign(canonical,null); }
    string Sign(string canonical, SelfCheckFailure failure) {
        if(failure!=null) failure.Step="sign";
        byte[] hash=SignatureHash(canonical);
        byte[] signature=new byte[64];int length,status;
        // SignHash on .NET Framework passes zero native flags. Keep the hardware operation itself silent.
        using(var handle=key.Handle)
            status=NCryptSignHash(handle,IntPtr.Zero,hash,hash.Length,signature,signature.Length,out length,0x40);
        if(failure!=null) failure.SignStatus=status;
        Renewal.Require(status==0 && length==64,"RENEW_IDENTITY_KEY_UNAVAILABLE");
        if(failure!=null) {
            failure.Step="verify";
            failure.SignStatus=null;
        }
        using(var verify=CngKey.Import(ReadPublicBlob(key),CngKeyBlobFormat.EccPublicBlob))
        using(var ec=new ECDsaCng(verify)) Renewal.Require(ec.VerifyHash(hash,signature),"RENEW_IDENTITY_KEY_UNAVAILABLE");
        return Renewal.Base64Url(signature);
    }
    public void Dispose() { key.Dispose(); }
}

// cbe653ca step 3 (PLAN-cbe653ca §2.1 interface 1, §2.2 Windows): one JIT runner config per job for this node's runner slot.
// The node key signs the request exactly as it signs the connection renewal (canonical JSON without "signature", raw r||s
// base64url); only LocalSystem opens that key, so the slot supervisor WhimwrenRunnerSlots (LocalSystem) asks through the verb
//   SwapBroker.exe --runner-jit    stdin {"contract":"whimwren.independent-ci.runner-jit-request/1","slot":"<slot>"}
// which answers one JSON line {ok,codes,encoded_jit_config,runner_id} on stdout: the config goes nowhere else.
internal static class RunnerJit {
    internal const string Contract="clued.ci-runner-jit/1", RequestContract="whimwren.independent-ci.runner-jit-request/1";
    // The issuing Worker (scripts/ci/runner-jit, POST /v1/runner/jit). A slot the Worker has not enabled answers 404 SLOT_DISABLED,
    // which the slot supervisor reads as "slot off" (the old runner service stays).
    internal static readonly string Issuer="https://clued-ci-runner-jit.tdoljef.workers.dev/v1/runner/jit";
    internal static readonly Regex SlotName=new Regex(@"\Awhimwren-ci-[a-z0-9]+(?:-[a-z0-9]+)*-(?:win|linux)-[0-9]{2}\z");
    static readonly Regex Code=new Regex(@"\A[A-Z][A-Z0-9_]{1,79}\z");

    // The signed body (worker.ts issue): every member but "signature" in canonical (ordinal-sorted) JSON is what is signed.
    internal static SortedDictionary<string,object> Body(string slot,string x,string y,string fingerprint,DateTime now,Func<string,string> sign) {
        Renewal.Require(slot!=null && SlotName.IsMatch(slot),"RUNNER_JIT_REQUEST_REFUSED");
        var body=new SortedDictionary<string,object>(StringComparer.Ordinal) {
            {"contract",Contract},{"slot",slot},{"identity_fingerprint",fingerprint},
            {"identity_public_jwk",new SortedDictionary<string,object>(StringComparer.Ordinal){{"crv","P-256"},{"kty","EC"},{"x",x},{"y",y}}},
            {"issued_at",Renewal.Stamp(now)}
        };
        body["signature"]=sign(Renewal.Json(body));
        return body;
    }
    internal static string Slot(string request) {
        Dictionary<string,object> doc;
        try { doc=Renewal.Object(request); } catch(Exception) { throw new BrokerRefusal("RUNNER_JIT_REQUEST_REFUSED"); }
        Renewal.Require(doc.Count==2 && Renewal.Str(doc,"contract")==RequestContract && Renewal.Str(doc,"slot")!=null && SlotName.IsMatch(Renewal.Str(doc,"slot")),
            "RUNNER_JIT_REQUEST_REFUSED");
        return Renewal.Str(doc,"slot");
    }
    // 201 {encoded_jit_config, runner_id}; any other status {codes:[...]} (404 SLOT_UNKNOWN/SLOT_DISABLED, 403, 409 RUNNER_ONLINE, 502, 503, 400).
    internal static Dictionary<string,object> Decode(int status,string text) {
        Dictionary<string,object> doc;
        try { doc=Renewal.Object(text); } catch(Exception) { throw new BrokerRefusal("RUNNER_JIT_ISSUER_REFUSED"); }
        if(status==201) {
            string config=Renewal.Str(doc,"encoded_jit_config");long id=Renewal.Number(doc,"runner_id");
            Renewal.Require(config!=null && Regex.IsMatch(config,@"\A[A-Za-z0-9+/=_-]+\z") && id>0,"RUNNER_JIT_ISSUER_REFUSED");
            return Result(new string[0],config,id);
        }
        var list=Renewal.List(doc,"codes");var codes=new List<string>();
        if(list!=null) foreach(object c in list) { var t=c as string; Renewal.Require(t!=null && Code.IsMatch(t),"RUNNER_JIT_ISSUER_REFUSED"); codes.Add(t); }
        Renewal.Require(codes.Count>0 && codes.Count<=8,"RUNNER_JIT_ISSUER_REFUSED");
        return Result(codes.ToArray(),null,null);
    }
    internal static Dictionary<string,object> Result(string[] codes,string config,long? runner) {
        return new Dictionary<string,object>{{"ok",config!=null},{"codes",codes},{"encoded_jit_config",config},{"runner_id",runner}};
    }
    static Dictionary<string,object> Post(string url,string body) {
        // As the renewal's Post: TLS 1.2 where the Framework default is older, no redirect, no credentials, 10 s.
        if((int)System.Net.ServicePointManager.SecurityProtocol!=0)
            System.Net.ServicePointManager.SecurityProtocol=System.Net.SecurityProtocolType.Tls12;
        var request=System.Net.WebRequest.CreateHttp(url);
        request.Method="POST";request.AllowAutoRedirect=false;request.UseDefaultCredentials=false;
        request.Timeout=10000;request.ReadWriteTimeout=10000;request.ContentType="application/json";
        var data=Renewal.Utf8.GetBytes(body);
        try {
            using(var send=request.GetRequestStream())send.Write(data,0,data.Length);
            System.Net.HttpWebResponse res;
            try {res=(System.Net.HttpWebResponse)request.GetResponse();}
            catch(System.Net.WebException e) {res=e.Response as System.Net.HttpWebResponse;if(res==null)throw new BrokerRefusal("RUNNER_JIT_ISSUER_UNAVAILABLE");}
            using(res) using(var stream=res.GetResponseStream()) {
                byte[] bytes=new byte[16385];int n=0;
                while(n<bytes.Length) {int count=stream.Read(bytes,n,bytes.Length-n);if(count==0)break;n+=count;}
                Renewal.Require(n>0 && n<bytes.Length,"RUNNER_JIT_ISSUER_REFUSED");
                return Decode((int)res.StatusCode,Renewal.Utf8.GetString(bytes,0,n));
            }
        } catch(BrokerRefusal){throw;}catch{throw new BrokerRefusal("RUNNER_JIT_ISSUER_UNAVAILABLE");}
        finally {request.Abort();}
    }
    internal static int Verb(TextReader input,TextWriter output) {
        Dictionary<string,object> result;
        try {
            Renewal.Require(WindowsIdentity.GetCurrent().User.Value=="S-1-5-18","RUNNER_JIT_NOT_LOCAL_SYSTEM");
            string slot=Slot(input.ReadToEnd());
            Renewal.Require(Issuer!=null,"RUNNER_JIT_ISSUER_NOT_CONFIGURED");
            using(var key=RenewalKey.Open())
                result=Post(Issuer,Renewal.Json(Body(slot,key.X,key.Y,key.Fingerprint,DateTime.UtcNow,key.Sign)));
        }
        catch(BrokerRefusal e) { result=Result(new[]{e.Code},null,null); }
        catch(Exception) { result=Result(new[]{"RUNNER_JIT_UNCONFIRMED"},null,null); }
        output.WriteLine(Renewal.Json(result));
        return (bool)result["ok"]?0:1;
    }
}

internal sealed class RenewalFiles : Renewal.Store
{
    readonly Action<string> checkParents;
    readonly Func<string,FileSecurity> forCreation;
    readonly Func<FileSecurity,byte[]> descriptorOf;
    readonly string dir, file, controller, publicPin;
    readonly bool ci;
    static FileSecurity ForCreation(string sddl) {
        var security=new FileSecurity();
        security.SetSecurityDescriptorSddlForm(sddl);
        return security;
    }
    static byte[] DescriptorOf(FileSecurity security) { return security.GetSecurityDescriptorBinaryForm(); }
    internal RenewalFiles(string root,string kind,string sid) : this(root,kind,sid,CheckParents,ForCreation,DescriptorOf) {}
    internal RenewalFiles(string root,string kind,string sid,Action<string> parents,
        Func<string,FileSecurity> create,Func<FileSecurity,byte[]> descriptor) {
        checkParents=parents; forCreation=create; descriptorOf=descriptor;
        ci=kind=="ci";controller=sid;
        publicPin=Path.Combine(root,"install","resident-upgrade.connection.json");
        dir=Path.Combine(ci ? Path.GetDirectoryName(root) : root,"secrets");
        file=Path.Combine(dir,ci ? "ci-admission.token" : "resident-upgrade.token");
        if(ci) {
            checkParents(file);
            try {File.GetAttributes(Path.Combine(dir,"ci-admission.connection.json.pending"));throw new BrokerRefusal("RENEW_PRIOR_ACTIVATION_PENDING");}
            catch(FileNotFoundException) { /* No outstanding activation from the previous generation. */ }
        }
    }
    string Target(string slot) {
        if(slot=="intent") return file+".renew-pending";
        if(slot=="token") return file;
        if(slot=="record") return ci ? Path.Combine(dir,"ci-admission.connection.json") : publicPin;
        throw new BrokerRefusal("RENEW_PRIVATE_PATH_REFUSED");
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Info {
        public uint Attributes; public System.Runtime.InteropServices.ComTypes.FILETIME Created,Accessed,Written;
        public uint Volume,SizeHigh,SizeLow,Links,IndexHigh,IndexLow;
    }
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern bool GetFileInformationByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle h,out Info info);
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
    static extern bool MoveFileExW(string source,string target,int flags);
    internal static void CheckParents(string file) {
        for(var d=Path.GetDirectoryName(file);d!=null;d=Path.GetDirectoryName(d)) {
            var attr=File.GetAttributes(d);
            Renewal.Require((attr&(FileAttributes.Directory|FileAttributes.ReparsePoint))==FileAttributes.Directory,"RENEW_PRIVATE_PATH_REFUSED");
            NodeProfilePublicFileV2.ValidateBootstrapAcl(Directory.GetAccessControl(d).GetSecurityDescriptorBinaryForm(),d);
        }
    }
    internal static string ReadProtected(string file,int max,bool optional,string reader,bool secret) {
        return ReadProtected(file,max,optional,reader,secret,CheckParents,DescriptorOf);
    }
    static string ReadProtected(string file,int max,bool optional,string reader,bool secret,Action<string> checkParents,Func<FileSecurity,byte[]> descriptorOf) {
        checkParents(file);
        try {
            var attr=File.GetAttributes(file);
            Renewal.Require((attr&(FileAttributes.Directory|FileAttributes.ReparsePoint))==0,"RENEW_PRIVATE_PATH_REFUSED");
            using(var f=new FileStream(file,FileMode.Open,FileAccess.Read,FileShare.Read)) {
                Info info;
                Renewal.Require(GetFileInformationByHandle(f.SafeFileHandle,out info) && info.Links==1 && f.Length>0 && f.Length<=max,"RENEW_PRIVATE_PATH_REFUSED");
                var descriptor=descriptorOf(f.GetAccessControl());
                NodeProfilePublicFileV2.ValidateBootstrapAcl(descriptor,file);
                if(secret) {
                    var acl=new RawSecurityDescriptor(descriptor,0);
                    bool reads=false;
                    foreach(System.Security.AccessControl.CommonAce ace in acl.DiscretionaryAcl) {
                        if(ace.AceQualifier!=System.Security.AccessControl.AceQualifier.AccessAllowed ||
                           ((uint)ace.AccessMask&0x90000001u)==0) continue;
                        string sid=ace.SecurityIdentifier.Value;
                        Renewal.Require(sid=="S-1-5-18" || sid=="S-1-5-32-544" || sid==reader,"RENEW_PRIVATE_ACL_REFUSED");
                        if(sid==reader) reads=true;
                    }
                    Renewal.Require(reader==null || reads,"RENEW_PRIVATE_ACL_REFUSED");
                }
                var data=new byte[(int)f.Length];
                try {
                    int n=0;while(n<data.Length) { int read=f.Read(data,n,data.Length-n);if(read==0) throw new EndOfStreamException(); n+=read; }
                    return Renewal.Utf8.GetString(data);
                } finally { Array.Clear(data,0,data.Length); }
            }
        } catch(FileNotFoundException) { if(optional) return null;throw; }
    }
    public override string Read(string slot) {
        return ReadProtected(Target(slot),slot=="intent"?8192:4096,slot!="token",ci&&slot!="intent"?controller:null,ci||slot!="record",checkParents,descriptorOf);
    }
    string Stage(string slot,string value) {
        string path=Target(slot), tmp=path+".renew-new",reader=ci&&slot!="intent"?controller:null;
        checkParents(path);
        bool publicRecord=!ci && slot=="record";
        var security=forCreation(publicRecord ? "O:SYG:SYD:P(A;;FA;;;SY)(A;;FR;;;BA)(A;;FR;;;AU)"
            : "O:SYG:SYD:P(A;;FA;;;SY)(A;;FA;;;BA)"+(reader==null?"":"(A;;FR;;;"+reader+")"));
        // Only administrators can replace children here. A torn staging write contains no remote commit by itself.
        if(File.Exists(tmp)) File.Delete(tmp);
        var bytes=Renewal.Utf8.GetBytes(value);
        try {
            using(var f=new FileStream(tmp,FileMode.CreateNew,System.Security.AccessControl.FileSystemRights.Write,
                FileShare.None,4096,FileOptions.WriteThrough,security)) { f.Write(bytes,0,bytes.Length);f.Flush(true); }
            Renewal.Require(ReadProtected(tmp,8192,false,reader,!publicRecord,checkParents,descriptorOf)==value,"RENEW_READBACK_FAILED");
            return tmp;
        } catch { File.Delete(tmp);throw; }
        finally { Array.Clear(bytes,0,bytes.Length); }
    }
    void Publish(string staged,string slot) {
        Renewal.Require(MoveFileExW(staged,Target(slot),9),"RENEW_ATOMIC_MOVE_FAILED");
    }
    public override void Put(string slot,string value) {
        string staged=Stage(slot,value);
        try {Publish(staged,slot);} finally {File.Delete(staged);}
    }
    public override void Place(string record,string token,string oldRecord,string oldToken) {
        string stagedRecord=null,stagedToken=null;
        try {
            string originalToken=Read("token");
            Renewal.Require(originalToken==oldToken && Read("record")==oldRecord,"RENEW_INTENT_CHANGED");
            if(record!=oldRecord) stagedRecord=Stage("record",record);
            if(originalToken!=token) stagedToken=Stage("token",token);
            if(stagedRecord!=null) Publish(stagedRecord,"record");
            if(stagedToken!=null) Publish(stagedToken,"token");
        } finally {
            if(stagedToken!=null) File.Delete(stagedToken);
            if(stagedRecord!=null) File.Delete(stagedRecord);
        }
    }
    public override void ClearIntent() { File.Delete(Target("intent")); }
}

internal sealed class RenewalPolicy
{
    internal const string FileName="ci-connection-renew.contract.json";
    readonly HashSet<string> codes=new HashSet<string>(StringComparer.Ordinal);
    internal RenewalPolicy(string json) {
        const string error="RENEW_CONTRACT_REFUSED";
        var doc=Renewal.Object(json);
        object value;
        var clear=doc.TryGetValue("clear_intent",out value) ? value as Dictionary<string,object> : null;
        Renewal.Require(Renewal.Str(doc,"contract")=="clued.ci-connection-renew/1" && clear!=null &&
            Renewal.Str(clear,"operation")=="replacement" && clear.TryGetValue("requires_renewed_false",out value) && Equals(value,true) &&
            clear.TryGetValue("requires_same_serialized_intent",out value) && Equals(value,true),error);
        var list=clear.TryGetValue("codes",out value) ? value as System.Collections.IList : null;
        Renewal.Require(list!=null && list.Count>0,error);
        foreach(object item in list) {
            string code=item as string;
            Renewal.Require(code!=null && Regex.IsMatch(code,@"\A[A-Z_]{3,80}\z") && codes.Add(code),error);
        }
    }
    internal bool CanClear(string code) { return codes.Contains(code); }
}

internal sealed class RenewalGateway
{
    const string Route="https://whimwren.com/v1/ci/node/renew";
    readonly string rpc, publicKey, scope;
    readonly Func<string,string> sign;
    readonly Func<string,string,string,Dictionary<string,object>> post;
    internal readonly Renewal.Context Context;
    internal static RenewalGateway Open(string root,SwapBroker.BrokerConfig config,string kind,RenewalKey key) {
        RenewalPolicy policy;
        var receipt=ActiveReceipt(root,out policy);
        var raw=RenewalFiles.ReadProtected(Path.Combine(root,@"record\installation.json"),262144,false,null,false);
        Renewal.Require(Renewal.Digest(raw)==Renewal.Str(receipt,"installationSha256"),"RENEW_INSTALL_CHANGED");
        var installation=Renewal.Object(raw);
        Renewal.Require(Renewal.Str(receipt,"acceptanceSha256")==config.AcceptanceSha256 && Renewal.Str(installation,"acceptanceSha256")==config.AcceptanceSha256 &&
            Renewal.Str(receipt,"nodeProfileSha256")==config.Node.Sha256,"RENEW_INSTALL_CHANGED");
        return new RenewalGateway(installation,Renewal.Str(receipt,"nodeIdentitySha256"),kind,key.Fingerprint,key.Sign,
            (url,publishable,body)=>Post(url,publishable,body,policy));
    }
    internal RenewalGateway(Dictionary<string,object> installation,string identity,string kind,string fingerprint,
        Func<string,string> sign,Func<string,string,string,Dictionary<string,object>> post) {
        this.sign=sign;this.post=post;
        scope=Renewal.Str(installation,"scope");
        rpc=Renewal.Str(installation,"supabaseUrl");publicKey=Renewal.Str(installation,"publishableKey");
        Renewal.Require((scope=="global" || (scope!=null && scope.StartsWith("project:",StringComparison.Ordinal) && Renewal.Id(scope.Substring(8)))) &&
            rpc!=null && Regex.IsMatch(rpc,@"\Ahttps://[a-z0-9]+\.supabase\.co\z") && publicKey!=null &&
            Regex.IsMatch(publicKey,@"\Asb_publishable_[A-Za-z0-9_-]+\z"),"RENEW_INSTALL_CHANGED");
        Context=new Renewal.Context {Kind=kind,Identity=identity,Fingerprint=fingerprint,
            BaselineBinding=Renewal.Str(installation,"ciPrincipalBindingId"),BaselinePin=Renewal.Str(installation,"ciTokenPinSha256")};
        Renewal.Require(NodeProfileV2.Hash(Context.Identity) && NodeProfileV2.Hash(Context.BaselinePin) && Renewal.Id(Context.BaselineBinding),"RENEW_INSTALL_CHANGED");
    }
    internal static Dictionary<string,object> ActiveReceipt(string root) {
        RenewalPolicy policy;
        return ActiveReceipt(root,out policy);
    }
    static Dictionary<string,object> ActiveReceipt(string root,out RenewalPolicy policy) {
        string pointer=RenewalFiles.ReadProtected(Path.Combine(root,@"upgrade\current.json"),16384,false,null,false);
        var current=Renewal.Object(pointer);
        string raw=RenewalFiles.ReadProtected(Path.Combine(root,@"install\install-receipt.json"),262144,false,null,false);
        Renewal.Require(Renewal.Digest(raw)==Renewal.Str(current,"installReceiptSha256"),"RENEW_GENERATION_NOT_PINNED");
        var receipt=Renewal.Object(raw);
        policy=CheckGeneration(root,current,receipt);
        return receipt;
    }
    internal static RenewalPolicy CheckGeneration(string root,Dictionary<string,object> current,Dictionary<string,object> receipt) {
        string digest=Renewal.Str(current,"residentManifestSha256");
        string binary=Path.Combine(root,"bin","SwapBroker.exe");
        Renewal.Require(NodeProfileV2.Hash(digest) && Renewal.Str(receipt,"residentManifestSha256")==digest &&
            String.Equals(typeof(SwapBroker).Assembly.Location,binary,StringComparison.OrdinalIgnoreCase) &&
            SwapBroker.ShaFile(binary)==Renewal.Str(receipt,"SwapBrokerSha256"),"RENEW_GENERATION_NOT_PINNED");
        string raw=RenewalFiles.ReadProtected(Path.Combine(root,"config","resident-installed-manifest.json"),262144,false,null,false);
        Renewal.Require(Renewal.Digest(raw)==digest,"RENEW_GENERATION_NOT_PINNED");
        var manifest=new JavaScriptSerializer().DeserializeObject(raw) as Dictionary<string,object>;
        var rows=manifest["files"] as object[];
        string expected=null, contractHash=null;
        foreach(var row in rows) {
            var entry=row as Dictionary<string,object>;
            if(Renewal.Str(entry,"path")=="windows/"+RenewalPolicy.FileName) {
                Renewal.Require(contractHash==null,"RENEW_GENERATION_NOT_PINNED");
                contractHash=Renewal.Str(entry,"sha256");
                Renewal.Require(NodeProfileV2.Hash(contractHash),"RENEW_GENERATION_NOT_PINNED");
            }
            if(Renewal.Str(entry,"path")!="windows/SwapBroker.cs") continue;
            Renewal.Require(expected==null,"RENEW_GENERATION_NOT_PINNED");
            expected=Renewal.Str(entry,"sha256");
        }
        Renewal.Require(NodeProfileV2.Hash(expected) && SwapBroker.ShaFile(Path.Combine(root,"bin","SwapBroker.cs"))==expected &&
            SwapBroker.ShaFile(Path.Combine(root,"resident",digest,"windows","SwapBroker.cs"))==expected,"RENEW_GENERATION_NOT_PINNED");
        string contract=RenewalFiles.ReadProtected(Path.Combine(root,"resident",digest,"windows",RenewalPolicy.FileName),16384,false,null,false);
        Renewal.Require(Renewal.Digest(contract)==contractHash,"RENEW_GENERATION_NOT_PINNED");
        return new RenewalPolicy(contract);
    }
    // Reinstall only (task 98440358): a freshly compiled copy of this source, run once as LocalSystem by the elevated
    // reinstall. It is not the installed generation, so the generation pin is not checked; the installation record must
    // still match its receipt.
    internal static RenewalGateway OpenForReinstall(string root,string contract,RenewalKey key) {
        var policy=new RenewalPolicy(contract);
        var receipt=Renewal.Object(RenewalFiles.ReadProtected(Path.Combine(root,@"install\install-receipt.json"),262144,false,null,false));
        string raw=RenewalFiles.ReadProtected(Path.Combine(root,@"record\installation.json"),262144,false,null,false);
        Renewal.Require(Renewal.Digest(raw)==Renewal.Str(receipt,"installationSha256"),"RENEW_INSTALL_CHANGED");
        return new RenewalGateway(Renewal.Object(raw),Renewal.Str(receipt,"nodeIdentitySha256"),"ci",key.Fingerprint,key.Sign,
            (url,publishable,body)=>Post(url,publishable,body,policy));
    }
    // One exchange of a CI connection that no longer works: only when it has expired and the node is not on duty.
    // Anything else leaves the files untouched and reports RENEW_CONNECTION_STILL_LIVE.
    internal Renewal.Connection RunOnce(Renewal.Store store) {
        bool replaced=false;
        var result=Renewal.Run(Context,store,()=>DateTime.UtcNow,Probe,Renew,(hash,next)=>{ Verify(hash,next); replaced=true; },(old,hash)=>{
            Renewal.Require(!old.OnDuty && old.Expires<=DateTime.UtcNow,"RENEW_CONNECTION_STILL_LIVE");
            return true;
        },Recover);
        Renewal.Require(replaced,"RENEW_CONNECTION_STILL_LIVE");
        return result;
    }
    internal static int ReinstallOnce(string controllerSid,string contractFile) {
        string code=null;BrokerRefusal refusal=null;Renewal.Connection result=null;
        try {
            using(var identity=WindowsIdentity.GetCurrent()) Renewal.Require(identity.IsSystem,"RENEW_IDENTITY_KEY_UNAVAILABLE");
            Renewal.Require(Regex.IsMatch(controllerSid,@"\AS-1-5-21(-\d{1,10}){4}\z"),"RENEW_REQUEST_REFUSED");
            string contract=File.ReadAllText(contractFile,Renewal.Utf8);
            using(var key=RenewalKey.Open()) {
                var gateway=OpenForReinstall(NodeProfileV2.FixedResidentRoot,contract,key);
                result=gateway.RunOnce(new RenewalFiles(NodeProfileV2.FixedResidentRoot,"ci",controllerSid));
            }
        } catch(BrokerRefusal e) {code=e.Code;refusal=e;}
        catch(CryptographicException) {code="RENEW_IDENTITY_KEY_UNAVAILABLE";}
        catch(FileNotFoundException) {code="RENEW_INSTALL_RECORD_ABSENT";}
        catch(DirectoryNotFoundException) {code="RENEW_INSTALL_RECORD_ABSENT";}
        catch(Exception) {code="RENEW_UNAVAILABLE";}
        Console.Out.WriteLine(Renewal.Json(new {contract="whimwren.independent-ci.reinstall-renew/1",code=code,
            grantRequestId=refusal==null?null:refusal.GrantRequestId,retryAfterSeconds=refusal==null?null:refusal.RetryAfterSeconds,
            bindingId=result==null?null:result.Binding,bindingGeneration=result==null?(long?)null:result.Generation}));
        return code==null?0:1;
    }
    const string SelfContract="clued.ci.connection-self/1";
    Dictionary<string,object> Self(string hash) {
        var reply=post(rpc+"/rest/v1/rpc/whimwren_ci_connection_self_v1",publicKey,
            Renewal.Json(new { p_token_hash=hash, p_input=new {scope=scope} }));
        Renewal.Require(Renewal.Str(reply,"status")=="ok" && Renewal.Str(reply,"contract")==SelfContract &&
            reply.ContainsKey("node") && Renewal.Id(Renewal.Str(reply,"binding_id")),"RENEW_CONNECTION_MISMATCH");
        Renewal.Expires(Renewal.Str(reply,"connection_expires_at"));return reply;
    }
    static Dictionary<string,object> Child(Dictionary<string,object> doc,string field) {
        object v;return doc.TryGetValue(field,out v)?v as Dictionary<string,object>:null;
    }
    internal static SortedDictionary<string,object> Unsigned(string project,string node,string kind,string fingerprint,string binding,
        long? generation,string oldHash,string next,string issued,bool yieldDuty=false) {
        var body=new SortedDictionary<string,object>(StringComparer.Ordinal) {
            {"contract","clued.ci-connection-renew/1"},{"project_id",project},{"node_id",node},{"kind",kind},{"identity_fingerprint",fingerprint},
            {"old_binding_id",binding},{"old_token_hash",oldHash},{"generation",generation},{"new_token_hash",next},{"issued_at",issued}
        };
        if(yieldDuty) body.Add("action","yield");
        return body;
    }
    Dictionary<string,object> Call(string project,string node,string binding,long? generation,string hash,string next,bool yieldDuty=false) {
        var body=Unsigned(project,node,Context.Kind,Context.Fingerprint,binding,generation,hash,next,Renewal.Stamp(DateTime.UtcNow),yieldDuty);
        body["signature"]=sign(Renewal.Json(body));
        Dictionary<string,object> reply;
        try { reply=post(Route,null,Renewal.Json(body)); }
        catch(BrokerRefusal e) {
            if(next==null && e.Code=="RENEW_PENDING_APPROVAL") throw new BrokerRefusal("RENEW_GATEWAY_REFUSED");
            throw;
        }
        Renewal.Require(Renewal.Str(reply,"status")==(next==null && !yieldDuty?"ok":"committed"),"RENEW_GATEWAY_REFUSED");
        return reply;
    }
    static Dictionary<string,object> Post(string url,string publishable,string body,RenewalPolicy policy) {
        // Old Framework application defaults may offer only TLS 1.0. Preserve the OS default when available.
        if((int)System.Net.ServicePointManager.SecurityProtocol!=0)
            System.Net.ServicePointManager.SecurityProtocol=System.Net.SecurityProtocolType.Tls12;
        var request=System.Net.WebRequest.CreateHttp(url);
        request.Method="POST";request.AllowAutoRedirect=false;request.UseDefaultCredentials=false;
        request.Timeout=10000;request.ReadWriteTimeout=10000;request.ContentType="application/json";
        if(publishable!=null) {request.Headers["apikey"]=publishable;request.Headers["Authorization"]="Bearer "+publishable;}
        var data=Renewal.Utf8.GetBytes(body);
        try {
            using(var send=request.GetRequestStream())send.Write(data,0,data.Length);
            System.Net.HttpWebResponse res;
            try {res=(System.Net.HttpWebResponse)request.GetResponse();}
            catch(System.Net.WebException e) {res=e.Response as System.Net.HttpWebResponse;if(res==null)throw new BrokerRefusal("RENEW_GATEWAY_UNAVAILABLE");}
            using(res) {
                if((int)res.StatusCode==503) throw new BrokerRefusal("RENEW_GATEWAY_UNAVAILABLE");
                using(var stream=res.GetResponseStream()) {
                    byte[] bytes=new byte[16385];int n=0;
                    while(n<bytes.Length) {int count=stream.Read(bytes,n,bytes.Length-n);if(count==0)break;n+=count;}
                    Renewal.Require(n>0 && n<bytes.Length,"RENEW_GATEWAY_REFUSED");
                    return DecodeResponse((int)res.StatusCode,Renewal.Utf8.GetString(bytes,0,n),policy);
                }
            }
        } catch(BrokerRefusal){throw;}catch{throw new BrokerRefusal("RENEW_GATEWAY_UNAVAILABLE");}
        finally {request.Abort();}
    }
    // PostgREST 错误体：message 是第一项原因，details（若有）是逗号分隔的全部原因。只认服务端原因码的形状，其余不带。
    internal static string[] ServerReasons(Dictionary<string,object> doc) {
        foreach(string field in new[]{"details","message"}) {
            string text=Renewal.Str(doc,field);
            if(text!=null && Regex.IsMatch(text,@"\A[a-z][a-z0-9_]{2,79}(,[a-z][a-z0-9_]{2,79}){0,7}\z"))
                return text.ToUpperInvariant().Split(',');
        }
        return null;
    }
    internal static Dictionary<string,object> DecodeResponse(int status,string json,RenewalPolicy policy) {
        if(status==503) throw new BrokerRefusal("RENEW_GATEWAY_UNAVAILABLE");
        var doc=Renewal.Object(json);
        if(status==202) {
            long seconds=Renewal.Number(doc,"retry_after_seconds");
            string id=Renewal.Str(doc,"request_id");
            Renewal.Require(Renewal.Str(doc,"status")=="pending_approval" && Renewal.Id(id) && seconds>0 && seconds<=Int32.MaxValue,"RENEW_GATEWAY_REFUSED");
            throw new BrokerRefusal("RENEW_PENDING_APPROVAL",false,id,(int)seconds);
        }
        if(status!=200) {
            string code=Renewal.Str(doc,"error_code");
            if(Renewal.Str(doc,"status")!="rejected") throw new BrokerRefusal("RENEW_GATEWAY_REFUSED"){Reasons=ServerReasons(doc)};
            // The original code passes through in the gateway's one shape (review N1): no copy of the server's code table here.
            // Clearing an intent still depends on the installed contract's clear_intent.codes only.
            Renewal.Require(code!=null && Regex.IsMatch(code,@"\A[A-Z_]{3,80}\z"),"RENEW_GATEWAY_REFUSED");
            object renewed;
            if(status==409 && policy.CanClear(code))
                throw new BrokerRefusal(code,doc.TryGetValue("renewed",out renewed) && Equals(renewed,false));
            throw new BrokerRefusal(code);
        }
        return doc;
    }
    Dictionary<string,object> CiNode(string hash,out Dictionary<string,object> self) {
        self=Self(hash);
        var n=Child(self,"node");
        Renewal.Require(n!=null && Renewal.Str(n,"identity_fingerprint")==Context.Fingerprint &&
            Renewal.Id(Renewal.Str(n,"node_id")) && Renewal.Number(n,"binding_generation")>0,"RENEW_CONNECTION_MISMATCH");
        return n;
    }
    internal Renewal.Connection Probe(string hash) {
        // Sign the original null selectors. The gateway resolves the node from the
        // registered public key and the old binding from its proof, even after expiry.
        var r=Call(null,null,null,null,hash,null);
        string node=Renewal.Str(r,"node_id");
        Renewal.Require(Renewal.Id(node) && Renewal.Str(r,"identity_fingerprint")==Context.Fingerprint &&
            Renewal.Id(Renewal.Str(r,"project_id")) && Renewal.Str(r,"kind")==Context.Kind,"RENEW_CONNECTION_MISMATCH");
        var result=Parse(r,node);
        ReadProbeFields(r,result);
        if(Context.Kind=="ci" && result.Expires>DateTime.UtcNow) {
            Dictionary<string,object> self;
            var n=CiNode(hash,out self);
            Renewal.Require(Renewal.Str(n,"node_id")==node && Renewal.Str(self,"binding_id")==result.Binding &&
                Renewal.Number(n,"binding_generation")==result.Generation && Renewal.Expires(Renewal.Str(self,"connection_expires_at"))==result.Expires,
                "RENEW_CONNECTION_MISMATCH");
            result.Receipt=Renewal.Str(n,"rebind_receipt_id");
        }
        return result;
    }
    internal void DelistForUpgrade(string hash,Renewal.Connection live,string operation,string grant) {
        var target=live.FleetTarget;
        Renewal.Require(Renewal.Str(target,"grant_id")==grant && target.ContainsKey("holder_package"),"FLEET_TARGET_CHANGED");
        if (!Equals(target["install_ready"],true)) {
            var info=target["holder_package"] as Dictionary<string,object>;
            bool delisted=Renewal.Str(info,"maintenance")=="delisted";
            Renewal.Require(delisted || !live.OnDuty || Equals(target["has_other_healthy"],false),"FLEET_WAITING_FOR_HANDOVER");
            // A delisted row can belong to a previous Grant. Only the server
            // knows its Grant and may replace it with this operation's intent.
            bool poll=delisted && Renewal.Str(target,"operation_id")==operation;
            Dictionary<string,object> answer;
            try {
                answer=post(rpc+"/rest/v1/rpc/whimwren_work_verify_v1",publicKey,Renewal.Json(new {
                    p_token_hash=hash,p_input=new {action="fleet_maintenance",command=poll?"status":"delist",scope=scope,node_id=live.Node,
                        binding_generation=live.Generation,grant_id=grant,operation_id=operation,method="in_place"}
                }));
            } catch(BrokerRefusal e) {
                // 服务端拒绝摘牌的原因（仅转大写）交给自拉回执；没带原因码的照旧。
                if(e.Code!="RENEW_GATEWAY_REFUSED" || e.Reasons==null) throw;
                throw new BrokerRefusal(e.Reasons[0]){Reasons=e.Reasons};
            }
            Renewal.Require(Renewal.Str(answer,"status")=="ok" && Renewal.Str(answer,"grant_id")==grant &&
                Renewal.Str(answer,"operation_id")==operation && answer.ContainsKey("install_ready") &&
                Equals(answer["install_ready"],true),"FLEET_MAINTENANCE_DRAINING");
            live.FleetTarget=Probe(hash).FleetTarget;
            Renewal.Require(Renewal.Str(live.FleetTarget,"operation_id")==operation,"FLEET_MAINTENANCE_DRAINING");
        }
    }
    void ReadProbeFields(Dictionary<string,object> reply,Renewal.Connection connection) {
        connection.WindowOpens=Renewal.Expires(Renewal.Str(reply,"renewal_window_opens_at"));
        object duty;
        Renewal.Require(connection.WindowOpens<=connection.Expires && reply.TryGetValue("on_duty",out duty) &&
            duty is bool && (Context.Kind=="ci" || !(bool)duty),"RENEW_CONNECTION_MISMATCH");
        connection.OnDuty=(bool)reply["on_duty"];
        object target;
        if (Context.Kind=="ci" && (reply.TryGetValue("fleet_update",out target) || reply.TryGetValue("fleet_target",out target))) connection.FleetTarget=target as Dictionary<string,object>;
    }
    static Renewal.Connection Parse(Dictionary<string,object> reply,string node) {
        Renewal.Require(Renewal.Id(node) && Renewal.Str(reply,"node_id")==node && Renewal.Id(Renewal.Str(reply,"binding_id")) &&
            Renewal.Number(reply,"binding_generation")>0,"RENEW_CONNECTION_MISMATCH");
        return new Renewal.Connection {Project=Renewal.Str(reply,"project_id"),Node=node,Binding=Renewal.Str(reply,"binding_id"),Generation=Renewal.Number(reply,"binding_generation"),
            Expires=Renewal.Expires(Renewal.Str(reply,"connection_expires_at")),Receipt=Renewal.Str(reply,"receipt_id")};
    }
    internal Renewal.Connection Renew(Renewal.Intent intent,string next) {
        var r=Call(intent.Project,intent.Node,intent.Binding,intent.Generation,intent.OldHash,next);
        Renewal.Require(Renewal.Str(r,"identity_fingerprint")==Context.Fingerprint && Renewal.Str(r,"old_binding_id")==intent.Binding &&
            Renewal.Str(r,"project_id")==intent.Project && Renewal.Str(r,"kind")==Context.Kind,"RENEW_CONNECTION_MISMATCH");
        return Parse(r,intent.Node);
    }
    internal void Verify(string hash,Renewal.Connection c) {
        if(Context.Kind=="ci") {
            Dictionary<string,object> self;
            var n=CiNode(hash,out self);
            Renewal.Require(Renewal.Str(self,"binding_id")==c.Binding && Renewal.Str(n,"node_id")==c.Node &&
                Renewal.Number(n,"binding_generation")==c.Generation && Renewal.Str(n,"rebind_receipt_id")==c.Receipt &&
                Renewal.Expires(Renewal.Str(self,"connection_expires_at"))==c.Expires,"RENEW_CONNECTION_MISMATCH");
        } else {
            var confirmation=Call(c.Project,c.Node,c.Binding,c.Generation,hash,null);
            Renewal.Require(Renewal.Str(confirmation,"project_id")==c.Project && Renewal.Str(confirmation,"kind")==Context.Kind &&
                Renewal.Str(confirmation,"identity_fingerprint")==Context.Fingerprint,"RENEW_CONNECTION_MISMATCH");
            var probe=Parse(confirmation,c.Node);
            ReadProbeFields(confirmation,probe); c.WindowOpens=probe.WindowOpens;
            Renewal.Require(probe.Binding==c.Binding && probe.Generation==c.Generation && probe.Expires==c.Expires,"RENEW_CONNECTION_MISMATCH");
        }
    }
    Renewal.Connection Recover(Renewal.Intent intent,string hash) {
        if(Context.Kind=="upgrade") return Probe(hash);
        Dictionary<string,object> self;
        Dictionary<string,object> node;
        try { node=CiNode(hash,out self); }
        catch(BrokerRefusal e) {
            // An unissued staged credential cannot use Self. Signed discovery distinguishes
            // missing proof from a gateway outage before we retry an uncommitted request.
            if(e.Code!="RENEW_GATEWAY_REFUSED") throw;
            return Probe(hash);
        }
        return new Renewal.Connection {Project=intent.Project,Node=Renewal.Str(node,"node_id"),
            Binding=Renewal.Str(self,"binding_id"),Generation=Renewal.Number(node,"binding_generation"),
            Receipt=Renewal.Str(node,"rebind_receipt_id"),Expires=Renewal.Expires(Renewal.Str(self,"connection_expires_at"))};
    }
    internal Renewal.Connection Run(Renewal.Store store,string requestId,Renewal.StandbyConfirmation confirmation) {
        return Renewal.Run(Context,store,()=>DateTime.UtcNow,Probe,Renew,Verify,(old,hash)=>{
            // 定时巡检可恢复服务端已提交的事务。新让班与尚未提交的续期都由邮箱驱动。
            if(requestId==null) return false;
            Renewal.Require(Renewal.Id(requestId),"RENEW_REQUEST_REFUSED");
            if(!old.OnDuty) return confirmation.Confirm(requestId,old,hash,DateTime.UtcNow);
            Renewal.Require(old.Expires>DateTime.UtcNow,"RENEW_HANDOVER_CONNECTION_INACTIVE");
            var ack=Call(old.Project,old.Node,old.Binding,old.Generation,hash,null,true);
            string target=Renewal.Str(ack,"to_binding_id");
            Renewal.Require(Renewal.Str(ack,"from_binding_id")==old.Binding && Renewal.Id(target) && target!=old.Binding &&
                Renewal.Id(Renewal.Str(ack,"receipt_id")),"RENEW_CONNECTION_MISMATCH");
            old.EffectiveAt=Renewal.Stamp(Renewal.Expires(Renewal.Str(ack,"effective_at")));
            old.Outcome="yielded";
            return false;
        },Recover);
    }
}
sealed class BrokerRefusal : Exception {
    public readonly string Code, GrantRequestId;
    public readonly bool ConfirmedNotRenewed;
    public readonly int? RetryAfterSeconds;
    public string[] Reasons; // 服务端给出的全部原因码（已转大写）；没有则为 null。
    public BrokerRefusal(string code,bool confirmedNotRenewed=false,string grantRequestId=null,int? retryAfterSeconds=null) : base(code) {
        Code=code; ConfirmedNotRenewed=confirmedNotRenewed; GrantRequestId=grantRequestId; RetryAfterSeconds=retryAfterSeconds;
    }
}

// Owner abort (DESIGN §6.5): the stop request the resident writes next to the broker request of the swap in flight.
// Pure (BrokerPureTests): exactly five fields, all equal to THIS swap's values, and a scanner-issuer stage only (the
// stages that publish no check); the resident's own copy of the rule is classify.mjs#ABORTABLE_IN_FLIGHT.
public static class StopRequest
{
    public const string Contract = "whimwren.independent-ci.swap-broker-stop/1";
    public const string ReceiptContract = "whimwren.independent-ci.swap-broker-stop-receipt/1";
    public static readonly int[] AbortableStages = { 2, 4, 6 };
    public const double GraceSeconds = 5;
    // Pure: what to do with a valid stop request this second, from the runner's status (state, pid) and the PID this
    // broker observed at the start. null = look again next second (still starting, or inside the grace after the start,
    // which keeps a stop away from the moment the helper creates its job); "SEND" = send the one SERVICE_CONTROL_STOP;
    // anything else settles the request with that code.
    public static string Decide(uint state, uint pid, uint independentPid, double secondsSinceStart)
    {
        if (state == 2 || secondsSinceStart < GraceSeconds) return null;
        if (state == 1 || state == 3) return "HELPER_ALREADY_STOPPING";
        if (state != 4 || pid == 0 || pid != independentPid) return "BROKER_STOP_NOT_THIS_HELPER";
        return "SEND";
    }
    public static void Validate(byte[] bytes, string requestId, string nonce, int stage, string configSha256)
    {
        Dictionary<string, object> v;
        try { v = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(bytes)); } catch { throw new BrokerRefusal("BROKER_STOP_SHAPE"); }
        if (v == null || v.Count != 5 || !(v.ContainsKey("contract") && v.ContainsKey("requestId") && v.ContainsKey("nonce") && v.ContainsKey("stage") && v.ContainsKey("configSha256"))
            || (v["contract"] as string) != Contract || !(v["stage"] is int)) throw new BrokerRefusal("BROKER_STOP_SHAPE");
        if ((v["requestId"] as string) != requestId || (v["nonce"] as string) != nonce || (int)v["stage"] != stage || (v["configSha256"] as string) != configSha256) throw new BrokerRefusal("BROKER_STOP_NOT_THIS_SWAP");
        if (Array.IndexOf(AbortableStages, stage) < 0) throw new BrokerRefusal("BROKER_STOP_STAGE_NOT_ABORTABLE");
    }
}

// The one control the broker may send: SERVICE_CONTROL_STOP to the runner service, through a handle opened with
// SERVICE_STOP | SERVICE_QUERY_STATUS only. LocalSystem holds that right through the runner DACL (SY); the resident
// and every other non-management principal hold none (ResidentScmV2.ValidateServiceSecurity).
static class RunnerStop
{
    [StructLayout(LayoutKind.Sequential)] struct ServiceStatus { public uint Type, State, Accept, Exit, Specific, Check, Hint; }
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr OpenSCManagerW(string machine, string database, uint access);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr OpenServiceW(IntPtr manager, string name, uint access);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool ControlService(IntPtr service, uint control, out ServiceStatus status);
    [DllImport("advapi32.dll")] static extern bool CloseServiceHandle(IntPtr handle);
    public static bool Send()
    {
        IntPtr manager = OpenSCManagerW(null, null, 1 /* SC_MANAGER_CONNECT */);
        if (manager == IntPtr.Zero) return false;
        try
        {
            IntPtr service = OpenServiceW(manager, ResidentScmV2.Name, 0x20 /* SERVICE_STOP */ | 0x4 /* SERVICE_QUERY_STATUS */);
            if (service == IntPtr.Zero) return false;
            try { ServiceStatus status; return ControlService(service, 1 /* SERVICE_CONTROL_STOP */, out status); }
            finally { CloseServiceHandle(service); }
        }
        finally { CloseServiceHandle(manager); }
    }
}

// Review MAJOR-1: the effective privileges of this process token. The install sets the service's required
// privileges (`sc privs`), so the SCM strips every other privilege; the host re-checks the real token at
// start, refuses to run with anything else, and records what it has for verify and the install receipt.
public static class BrokerTokenPrivileges
{
    [System.Runtime.InteropServices.DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(System.IntPtr process, uint access, out System.IntPtr token);
    [System.Runtime.InteropServices.DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(System.IntPtr token, int cls, System.IntPtr info, int length, out int needed);
    [System.Runtime.InteropServices.DllImport("advapi32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode, SetLastError = true)] static extern bool LookupPrivilegeNameW(string system, ref long luid, System.Text.StringBuilder name, ref int length);
    [System.Runtime.InteropServices.DllImport("kernel32.dll")] static extern System.IntPtr GetCurrentProcess();
    [System.Runtime.InteropServices.DllImport("kernel32.dll")] static extern bool CloseHandle(System.IntPtr h);

    public static string[] Current()
    {
        System.IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 8 /* TOKEN_QUERY */, out token)) throw new System.InvalidOperationException("TOKEN_QUERY_FAILED");
        try
        {
            int needed; GetTokenInformation(token, 3 /* TokenPrivileges */, System.IntPtr.Zero, 0, out needed);
            if (needed < 4 || needed > 65536) throw new System.InvalidOperationException("TOKEN_PRIVILEGES_SIZE");
            System.IntPtr buffer = System.Runtime.InteropServices.Marshal.AllocHGlobal(needed);
            try
            {
                if (!GetTokenInformation(token, 3, buffer, needed, out needed)) throw new System.InvalidOperationException("TOKEN_PRIVILEGES_QUERY_FAILED");
                int count = System.Runtime.InteropServices.Marshal.ReadInt32(buffer);
                if (count < 0 || 4 + count * 12 > needed) throw new System.InvalidOperationException("TOKEN_PRIVILEGES_SHAPE");
                var names = new System.Collections.Generic.List<string>();
                for (int i = 0; i < count; i++)
                {
                    long luid = System.Runtime.InteropServices.Marshal.ReadInt64(buffer, 4 + i * 12);
                    var name = new System.Text.StringBuilder(128); int length = name.Capacity;
                    if (!LookupPrivilegeNameW(null, ref luid, name, ref length)) throw new System.InvalidOperationException("TOKEN_PRIVILEGE_NAME_FAILED");
                    names.Add(name.ToString());
                }
                names.Sort(System.StringComparer.Ordinal);
                return names.ToArray();
            }
            finally { System.Runtime.InteropServices.Marshal.FreeHGlobal(buffer); }
        }
        finally { CloseHandle(token); }
    }

    // Pure: the privileges present that the allow-list does not name (sorted).
    public static string[] Disallowed(string[] present, string[] allowed)
    {
        var extra = new System.Collections.Generic.List<string>();
        foreach (var p in present) if (System.Array.IndexOf(allowed, p) < 0) extra.Add(p);
        extra.Sort(System.StringComparer.Ordinal);
        return extra.ToArray();
    }

    public static string Json(string[] privileges, int pid)
    {
        var parts = new string[privileges.Length];
        for (int i = 0; i < privileges.Length; i++) parts[i] = "\"" + privileges[i] + "\"";
        return "{\"contract\":\"whimwren.independent-ci.service-token-privileges/1\",\"pid\":" + pid + ",\"privileges\":[" + string.Join(",", parts) + "]}";
    }
}
