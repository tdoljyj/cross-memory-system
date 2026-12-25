// WhimwrenRunnerSlots.exe (cbe653ca step 3; PLAN-cbe653ca-jit-runner-20261211 §2.2 Windows, §2.5): the Windows runner slot supervisor.
//
//   WhimwrenRunnerSlots.exe "C:\ProgramData\CluedIndependentCI\resident"        the service WhimwrenRunnerSlots (LocalSystem)
//
// Compiled by install-resident.ps1 (step 'runner-slots') into the admin-only bin\ from the installed resident copy, together with
// CompanionJobHost.cs, whose job-object code it uses (one source: the same suspended start inside a KILL_ON_JOB_CLOSE job, the same
// drain). The service starts the resident's src\runner-slot.mjs with runtime\node.exe, after checking it against that resident's
// installed manifest, in a job object of its own, and starts it again after 5, 10, 20, 40, then every 60 s. runner-slot.mjs decides;
// this program does what needs LocalSystem, through verbs that answer with one JSON line on stdout:
//   --old-service <slots>           this node's slot and its old runner service (state, start type, busy, hook variables)
//   --old-service-disable <slots>   stdin {"service"}: remember its start type, disable it, stop it
//   --old-service-restore <slots>   stdin {"service"}: new password for the account and the service, the start type back, start it
//   --prepare-body <slots>          the runner body runner-bin\<sha256 of the carrier runner archive> (bin and externals, read-only)
//   --launch <slots>                stdin: the launch spec (with the JIT config): one runner job, see RunnerSlotJob.Launch
//   --deny-machine-writes add|remove  the three deny ACEs for whimwren-runner (C:\ProgramData root, C:\Users\Public, C:\Windows\Temp)
//   --operator-wsl "C:\Program Files\WSL\wsl.exe" --distribution <d> --user root --exec /usr/bin/python3.12 -I -c <loader> <sha256> <verb> ...
//                                   wsl.exe as the logged-on Owner (a distribution is per user), stdin and stdout passed through: the
//                                   Linux slots' verbs (src/runner-slot.mjs linuxPorts, RunnerSlotOperator)
// Each job: a new job root <slots>\<slot>\<n> created with its final ACL (whimwren-runner reads; only _work and _diag are writable), the
// body hard-linked into it (the files keep the body's read-only ACL), whimwren-runner's password set to a new random value nobody keeps,
// LogonUser and a new profile, the runner started suspended inside a KILL_ON_JOB_CLOSE job with only the launch spec's variables on
// top of the account's own environment, the JIT config in its environment and never on a command line; when it exits the job is
// terminated and drained, the profile unloaded and deleted (HKCU and the credential store with it) and the job root deleted.
using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32;

public sealed class SlotRefusal : Exception {
  public readonly string Code;
  public SlotRefusal(string code) : base(code) { Code = code; }
}

public sealed class RunnerSlotLaunch {
  public string Slot, Body, JobRoot;
  public int Sequence;
  public SortedDictionary<string, string> Environment;
}

// Pure: no file, registry, service or process is touched here (RunnerSlotPureTests.cs).
public static class RunnerSlotCore {
  public const string LaunchContract = "whimwren.independent-ci.runner-slot-launch/1";
  public const string ReportContract = "whimwren.independent-ci.runner-slot-report/1";
  public const string StateContract = "whimwren.independent-ci.runner-slot-old-service/1";
  public const string SlotsRoot = @"C:\whimwren-ci\slots";
  public const string CarrierDirectory = @"C:\ProgramData\WhimwrenControl\runner";
  public const string CarrierMarker = @"C:\ProgramData\WhimwrenControl\runner.first-install-complete";
  public const string ServicePrefix = "actions.runner.tdoljyj-cross-memory-system.";
  public const string SlotAccount = "whimwren-runner";
  public const string JitVariable = "ACTIONS_RUNNER_INPUT_JITCONFIG";
  public const string EntryPath = "src/runner-slot.mjs";
  public static readonly Regex SlotName = new Regex(@"\Awhimwren-ci-[a-z0-9]+(?:-[a-z0-9]+)*-win-[0-9]{2}\z");
  // Whimwren rename B4: the hook settings under their new WHIMWREN_RUNNER_HOOK_ names too (runner-slot.mjs HOOK).
  public static readonly Regex Hook = new Regex(@"\A(?:ACTIONS_RUNNER_HOOK_|CLUED_RUNNER_HOOK_|WHIMWREN_RUNNER_HOOK_)[A-Z0-9_]+\z");
  public static readonly Regex Hex64 = new Regex(@"\A[0-9a-f]{64}\z");
  static readonly Regex JitConfig = new Regex(@"\A[A-Za-z0-9+/=_-]+\z");
  static readonly string[] LaunchKeys = { "body", "contract", "environment", "sequence", "slot" };
  // What the account's own environment may not carry into the runner: every runner input and setting, the hook variables (only the
  // launch spec's) and npm's settings (only the launch spec's cache).
  static readonly string[] Stripped = { "ACTIONS_RUNNER_", "CLUED_RUNNER_HOOK_", "WHIMWREN_RUNNER_HOOK_", "RUNNER_", "NPM_CONFIG_" };

  // Back-off after the n-th failure in a row (CompanionSupervisor's): 5, 10, 20, 40, then 60 s.
  public static int BackoffSeconds(int n) { return n <= 0 ? 0 : n >= 5 ? 60 : 5 << (n - 1); }

  public static string Normalize(string root) {
    if (root == null || root.Length < 4 || root.IndexOf('\0') >= 0 || !Path.IsPathRooted(root) || root[1] != ':') throw new SlotRefusal("RUNNER_SLOT_ROOT_REFUSED");
    return Path.GetFullPath(root).TrimEnd('\\');
  }
  public static string JobRoot(string slotsRoot, string slot, int sequence) { return slotsRoot + "\\" + slot + "\\" + sequence.ToString(System.Globalization.CultureInfo.InvariantCulture); }
  public static string WorkTemp(string jobRoot) { return jobRoot + @"\_work\_tmp"; }
  public static string NpmCache(string jobRoot) { return jobRoot + @"\_work\_npm-cache"; }
  public static string ToolCache(string slotsRoot) { return slotsRoot + @"\cache\tool"; }
  public static string Listener(string jobRoot) { return jobRoot + @"\bin\Runner.Listener.exe"; }
  // The runner's command line: the listener and "run", nothing else (the JIT config is in its environment).
  public static string CommandLine(string jobRoot) { return "\"" + Listener(jobRoot) + "\" run"; }
  static bool Same(string a, string b) { return a != null && b != null && string.Equals(a, b, StringComparison.OrdinalIgnoreCase); }

  public static Dictionary<string, object> ParseObject(string json, string code) {
    try { Dictionary<string, object> d = new JavaScriptSerializer().DeserializeObject(json) as Dictionary<string, object>; if (d != null) return d; } catch { }
    throw new SlotRefusal(code);
  }

  // The launch spec runner-slot.mjs sends on stdin, checked against the slots root: refusal codes only, never the text.
  public static RunnerSlotLaunch ParseLaunch(string json, string slotsRoot) {
    Dictionary<string, object> d = ParseObject(json, "RUNNER_SLOT_LAUNCH_NOT_JSON");
    if (d.Count != LaunchKeys.Length) throw new SlotRefusal("RUNNER_SLOT_LAUNCH_KEYS");
    foreach (string k in LaunchKeys) if (!d.ContainsKey(k)) throw new SlotRefusal("RUNNER_SLOT_LAUNCH_KEYS");
    if (!(d["contract"] is string) || (string)d["contract"] != LaunchContract) throw new SlotRefusal("RUNNER_SLOT_LAUNCH_CONTRACT");
    string slot = d["slot"] as string;
    if (slot == null || !SlotName.IsMatch(slot)) throw new SlotRefusal("RUNNER_SLOT_LAUNCH_SLOT");
    if (!(d["sequence"] is int) || (int)d["sequence"] < 1) throw new SlotRefusal("RUNNER_SLOT_LAUNCH_SEQUENCE");
    int sequence = (int)d["sequence"];
    string body = d["body"] as string, prefix = slotsRoot + @"\runner-bin\";
    if (body == null || !body.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) || !Hex64.IsMatch(body.Substring(prefix.Length))) throw new SlotRefusal("RUNNER_SLOT_LAUNCH_BODY");
    string jobRoot = JobRoot(slotsRoot, slot, sequence);
    Dictionary<string, object> e = d["environment"] as Dictionary<string, object>;
    if (e == null) throw new SlotRefusal("RUNNER_SLOT_LAUNCH_ENVIRONMENT");
    SortedDictionary<string, string> env = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    string[] required = { "TEMP", "TMP", "RUNNER_TOOL_CACHE", "npm_config_cache", JitVariable };
    foreach (KeyValuePair<string, object> kv in e) {
      string v = kv.Value as string;
      if (v == null || v.IndexOf('\0') >= 0 || v.Length > 32766) throw new SlotRefusal("RUNNER_SLOT_LAUNCH_ENVIRONMENT");
      if (Array.IndexOf(required, kv.Key) < 0 && !Hook.IsMatch(kv.Key)) throw new SlotRefusal("RUNNER_SLOT_LAUNCH_ENVIRONMENT");
      if (env.ContainsKey(kv.Key)) throw new SlotRefusal("RUNNER_SLOT_LAUNCH_ENVIRONMENT");
      env[kv.Key] = v;
    }
    foreach (string k in required) if (!e.ContainsKey(k)) throw new SlotRefusal("RUNNER_SLOT_LAUNCH_ENVIRONMENT");
    if (!Same(env["TEMP"], WorkTemp(jobRoot)) || !Same(env["TMP"], WorkTemp(jobRoot)) || !Same(env["RUNNER_TOOL_CACHE"], ToolCache(slotsRoot)) ||
        !Same(env["npm_config_cache"], NpmCache(jobRoot)) || !JitConfig.IsMatch(env[JitVariable])) throw new SlotRefusal("RUNNER_SLOT_LAUNCH_ENVIRONMENT");
    RunnerSlotLaunch s = new RunnerSlotLaunch();
    s.Slot = slot; s.Sequence = sequence; s.Body = body; s.JobRoot = jobRoot; s.Environment = env;
    return s;
  }

  // The runner's environment: the account's own (its profile's variables), without what Stripped names, and the spec on top.
  public static SortedDictionary<string, string> RunnerEnvironment(IDictionary account, IDictionary<string, string> spec) {
    SortedDictionary<string, string> env = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    foreach (DictionaryEntry kv in account) {
      string k = kv.Key as string, v = kv.Value as string;
      if (k == null || v == null || k.Length == 0 || k[0] == '=' || k.IndexOf('=') >= 0 || k.IndexOf('\0') >= 0 || v.IndexOf('\0') >= 0) continue;
      bool drop = false;
      foreach (string p in Stripped) if (k.StartsWith(p, StringComparison.OrdinalIgnoreCase)) drop = true;
      if (!drop) env[k] = v;
    }
    foreach (KeyValuePair<string, string> kv in spec) env[kv.Key] = kv.Value;
    return env;
  }
  public static string EnvironmentBlock(SortedDictionary<string, string> env) {
    StringBuilder b = new StringBuilder();
    foreach (KeyValuePair<string, string> kv in env) b.Append(kv.Key).Append('=').Append(kv.Value).Append('\0');
    b.Append('\0');
    if (b.Length > 32767) throw new SlotRefusal("RUNNER_SLOT_ENVIRONMENT_TOO_LONG");
    return b.ToString();
  }

  // The old service of this node's slot: services named "actions.runner.tdoljyj-cross-memory-system.<slot>" that run as whimwren-runner
  // (the carrier runner of the first install runs as whimwren-control and is never one). Exactly one, or none (code says why).
  public static string OldServiceOf(IList<KeyValuePair<string, string>> servicesWithAccount, out string slot, out string code) {
    slot = null; code = null; string found = null; int n = 0;
    foreach (KeyValuePair<string, string> s in servicesWithAccount) {
      if (s.Key == null || !s.Key.StartsWith(ServicePrefix, StringComparison.Ordinal)) continue;
      string name = s.Key.Substring(ServicePrefix.Length);
      if (!SlotName.IsMatch(name) || !IsSlotAccount(s.Value)) continue;
      n++; found = s.Key; slot = name;
    }
    if (n == 1) return found;
    slot = null; code = n == 0 ? "RUNNER_SLOT_NO_OLD_SERVICE" : "RUNNER_SLOT_OLD_SERVICE_AMBIGUOUS";
    return null;
  }
  public static bool IsSlotAccount(string objectName) {
    if (objectName == null) return false;
    int at = objectName.IndexOf('\\');
    if (at < 0) return false;
    string domain = objectName.Substring(0, at), user = objectName.Substring(at + 1);
    return Same(user, SlotAccount) && (domain == "." || Same(domain, System.Environment.MachineName));
  }
  // ImagePath "C:\whimwren-ci\runner-x\bin\RunnerService.exe" (quoted or not) -> C:\whimwren-ci\runner-x
  public static string ServiceRootOf(string imagePath) {
    if (imagePath == null) return null;
    string p = imagePath.Trim();
    if (p.StartsWith("\"")) { int end = p.IndexOf('"', 1); if (end < 0) return null; p = p.Substring(1, end - 1); }
    else { int sp = p.IndexOf(' '); if (sp >= 0) p = p.Substring(0, sp); }
    string bin = Path.GetDirectoryName(p);
    if (bin == null || !Same(Path.GetFileName(bin), "bin")) return null;
    return Path.GetDirectoryName(bin);
  }
  public static string StateName(string status) { return Regex.Replace(status ?? "unknown", "(?<=[a-z])([A-Z])", "-$1").ToLowerInvariant(); }
  public static string StartTypeName(int start) { return start == 2 ? "auto" : start == 3 ? "demand" : start == 4 ? "disabled" : start == 0 ? "boot" : start == 1 ? "system" : "unknown"; }

  // ACLs. The job root: SYSTEM and Administrators full, whimwren-runner reads and runs, may add files to the root itself (the runner
  // writes its JIT settings there) and has modify on what it created. _work and _diag: whimwren-runner modify.
  public static string RootSddl(string sid) { return "D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;" + sid + ")(A;;0x2;;;" + sid + ")(A;OICIIO;0x1301bf;;;CO)"; }
  public static string WritableSddl(string sid) { return "D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1301bf;;;" + sid + ")"; }
  public static string BodySddl(string sid) { return "D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;" + sid + ")"; }
  // The three deny ACEs (PLAN §2.2): no file or folder in the root of C:\ProgramData; nothing written in C:\Users\Public, C:\Windows\Temp.
  public const int DenyRootRights = 0x6;      // FILE_ADD_FILE | FILE_ADD_SUBDIRECTORY, this folder only
  public const int DenyTreeRights = 0x156;    // + FILE_WRITE_EA | FILE_DELETE_CHILD | FILE_WRITE_ATTRIBUTES, folder, subfolders and files
  public static readonly string[][] DenyTargets = { new[] { @"C:\ProgramData", "root" }, new[] { @"C:\Users\Public", "tree" }, new[] { @"C:\Windows\Temp", "tree" } };
  public static FileSystemAccessRule DenyRule(SecurityIdentifier sid, string kind) {
    return kind == "root" ? new FileSystemAccessRule(sid, (FileSystemRights)DenyRootRights, InheritanceFlags.None, PropagationFlags.None, AccessControlType.Deny)
      : new FileSystemAccessRule(sid, (FileSystemRights)DenyTreeRights, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Deny);
  }

  // The service's entry: upgrade\current.json names the resident, config\resident-installed-manifest.json is that resident's
  // manifest (its SHA-256 is the resident) and its src/runner-slot.mjs row pins the file. null: fine; otherwise the refusal code.
  public static string CheckEntry(string currentJson, byte[] manifest, byte[] entry, out string residentSha) {
    residentSha = null;
    Dictionary<string, object> cur;
    try { cur = ParseObject(currentJson, "x"); } catch (SlotRefusal) { return "RUNNER_SLOT_RESIDENT_UNREADABLE"; }
    object g; if (!cur.TryGetValue("residentManifestSha256", out g) || !(g is string) || !Hex64.IsMatch((string)g)) return "RUNNER_SLOT_RESIDENT_UNREADABLE";
    if (manifest == null || Sha256(manifest) != (string)g) return "RUNNER_SLOT_MANIFEST_NOT_THE_RESIDENT";
    Dictionary<string, object> m;
    try { m = ParseObject(Encoding.UTF8.GetString(manifest), "x"); } catch (SlotRefusal) { return "RUNNER_SLOT_MANIFEST_UNREADABLE"; }
    object files; m.TryGetValue("files", out files);
    object[] rows = files as object[];
    if (rows == null) { ArrayList al = files as ArrayList; if (al != null) rows = al.ToArray(); }
    if (rows == null) return "RUNNER_SLOT_MANIFEST_UNREADABLE";
    Dictionary<string, object> row = null; int n = 0;
    foreach (object o in rows) { Dictionary<string, object> r = o as Dictionary<string, object>; object p; if (r != null && r.TryGetValue("path", out p) && (p as string) == EntryPath) { row = r; n++; } }
    if (n != 1) return "RUNNER_SLOT_ENTRY_NOT_IN_MANIFEST";
    object sha, bytes; row.TryGetValue("sha256", out sha); row.TryGetValue("bytes", out bytes);
    if (entry == null || !(sha is string) || Sha256(entry) != (string)sha || !(bytes is int) || (int)bytes != entry.Length) return "RUNNER_SLOT_ENTRY_CHANGED";
    residentSha = (string)g;
    return null;
  }
  public static string Sha256(byte[] b) { using (SHA256 h = SHA256.Create()) return BitConverter.ToString(h.ComputeHash(b)).Replace("-", "").ToLowerInvariant(); }

  public static string Json(IDictionary<string, object> d) { return new JavaScriptSerializer().Serialize(d); }
  public static string Refused(string contract, string code) {
    Dictionary<string, object> d = new Dictionary<string, object>(); d["contract"] = contract; d["ok"] = false; d["code"] = code; return Json(d);
  }
  public static string NewPassword() {
    byte[] b = new byte[24];
    using (RandomNumberGenerator r = RandomNumberGenerator.Create()) r.GetBytes(b);
    return Convert.ToBase64String(b).Replace('+', 'x').Replace('/', 'y') + "aA1!";
  }

  // --operator-wsl (PLAN-cbe653ca-s4-blockers item 3): a WSL distribution belongs to the user who registered it, so LocalSystem sees
  // none of the Owner's; the Linux slots' verbs run through wsl.exe started with the Owner's session token. Only wsl.exe, only this
  // exact shape (as root, the fixed python3.12 -I -c loader, the tool's sha256, one of the tool's verbs) and only a distribution of
  // this node's Linux slots in node-profiles.json.
  public const string WslExe = @"C:\Program Files\WSL\wsl.exe";
  public const string CompanionAccountContract = "whimwren.independent-ci.companion-account/1";
  static readonly Regex UserSid = new Regex(@"\AS-1-5-21-[0-9]+-[0-9]+-[0-9]+-[0-9]+\z");
  static readonly Regex Plain = new Regex(@"\A[A-Za-z0-9][A-Za-z0-9._-]*\z");
  static readonly string[] OperatorShape = { "--distribution", null, "--user", "root", "--exec", "/usr/bin/python3.12", "-I", "-c" };
  static readonly string[] OperatorVerbs = { "--slots", "--old-service", "--old-service-disable", "--old-service-restore", "--prepare-host", "--prepare-body", "--launch" };

  // The command line for wsl.exe (CommandLineToArgvW gives back each argument as it came), or the refusal.
  public static string OperatorCommandLine(string[] args, ICollection<string> distros) {
    if (args == null || args.Length < 2 || args[0] != "--operator-wsl" || !Same(args[1], WslExe)) throw new SlotRefusal("RUNNER_SLOT_OPERATOR_PROGRAM");
    bool ok = args.Length >= 13;
    for (int i = 0; ok && i < OperatorShape.Length; i++) if (OperatorShape[i] != null && args[2 + i] != OperatorShape[i]) ok = false;
    ok = ok && Plain.IsMatch(args[3]) && args[10].Length > 0 && Hex64.IsMatch(args[11]) && Array.IndexOf(OperatorVerbs, args[12]) >= 0;
    for (int i = 13; ok && i < args.Length; i++) if (!Plain.IsMatch(args[i])) ok = false;
    string line = ok ? WhimwrenCompanionJobHost.CommandLine(args, 1) : null;
    if (line == null) throw new SlotRefusal("RUNNER_SLOT_OPERATOR_ARGS");
    if (distros == null || !distros.Contains(args[3])) throw new SlotRefusal("RUNNER_SLOT_OPERATOR_DISTRIBUTION");
    return line;
  }

  // The Owner's session: the active one, else a disconnected one (WSL keeps running there); none: not logged on.
  public static int OperatorSession(int[] ids, string[] sids, bool[] active, string sid) {
    int disconnected = -1;
    for (int i = 0; i < ids.Length; i++) {
      if (!Same(sids[i], sid)) continue;
      if (active[i]) return ids[i];
      if (disconnected < 0) disconnected = ids[i];
    }
    if (disconnected < 0) throw new SlotRefusal("RUNNER_SLOT_OPERATOR_NOT_LOGGED_ON");
    return disconnected;
  }

  // install\companion-account.json: the Owner who runs the distributions is its operatorSid.
  public static string OperatorSid(string json) {
    Dictionary<string, object> d = ParseObject(json, "RUNNER_SLOT_OPERATOR_UNKNOWN");
    object contract, sid; d.TryGetValue("contract", out contract); d.TryGetValue("operatorSid", out sid);
    if ((contract as string) != CompanionAccountContract || !(sid is string) || !UserSid.IsMatch((string)sid)) throw new SlotRefusal("RUNNER_SLOT_OPERATOR_UNKNOWN");
    return (string)sid;
  }

  static object[] Items(object o) { object[] a = o as object[]; if (a != null) return a; ArrayList l = o as ArrayList; return l != null ? l.ToArray() : new object[0]; }
  // The distributions of this host's Linux slots (linux_runner and additional_linux_runners), each once; unreadable: none.
  public static List<string> OperatorDistributions(string profilesJson, string hostname) {
    List<string> found = new List<string>();
    Dictionary<string, object> profiles;
    try { profiles = ParseObject(profilesJson, "x"); } catch (SlotRefusal) { return found; }
    object hosts; profiles.TryGetValue("hosts", out hosts);
    foreach (object h in Items(hosts)) {
      Dictionary<string, object> host = h as Dictionary<string, object>; object name;
      if (host == null || !host.TryGetValue("hostname", out name) || !Same(name as string, hostname)) continue;
      List<object> runners = new List<object>();
      object first, more;
      if (host.TryGetValue("linux_runner", out first)) runners.Add(first);
      if (host.TryGetValue("additional_linux_runners", out more)) runners.AddRange(Items(more));
      foreach (object r in runners) {
        Dictionary<string, object> runner = r as Dictionary<string, object>; object distro;
        if (runner != null && runner.TryGetValue("distro", out distro) && distro is string && Plain.IsMatch((string)distro) && !found.Contains((string)distro)) found.Add((string)distro);
      }
    }
    return found;
  }
}

// Who runs the job. The node: whimwren-runner with a new password, a service logon and a new profile (SlotAccountIdentity). The local
// test: the caller itself with a profile directory of its own (RunnerSlotPureTests.cs CurrentUserIdentity).
public interface ISlotIdentity {
  void Begin(string slotDir, int sequence);
  IntPtr Token { get; }               // IntPtr.Zero: CreateProcessW as the caller
  string Desktop { get; }
  string RootSddl { get; }            // null: inherit (the local test)
  string WritableSddl { get; }
  IDictionary Environment();
  bool End();                         // true: no profile of the job is left
}

public sealed class SlotAccountIdentity : ISlotIdentity {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct ProfileInfo { public int Size, Flags; public string UserName, ProfilePath, DefaultPath, ServerName, PolicyPath; public IntPtr Profile; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct UserInfo1003 { public string Password; }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool LogonUserW(string user, string domain, string password, int type, int provider, out IntPtr token);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool LoadUserProfileW(IntPtr token, ref ProfileInfo info);
  [DllImport("userenv.dll", SetLastError = true)] static extern bool UnloadUserProfile(IntPtr token, IntPtr profile);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool DeleteProfileW(string sid, string path, string computer);
  [DllImport("userenv.dll", SetLastError = true)] static extern bool CreateEnvironmentBlock(out IntPtr block, IntPtr token, bool inherit);
  [DllImport("userenv.dll", SetLastError = true)] static extern bool DestroyEnvironmentBlock(IntPtr block);
  [DllImport("netapi32.dll", CharSet = CharSet.Unicode)] static extern int NetUserSetInfo(string server, string user, int level, ref UserInfo1003 info, out int error);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  const string ProfileList = @"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\";
  readonly string sid;
  IntPtr token = IntPtr.Zero, profile = IntPtr.Zero;
  public SlotAccountIdentity() { sid = AccountSid().Value; }
  public static SecurityIdentifier AccountSid() {
    try { return (SecurityIdentifier)new NTAccount(RunnerSlotCore.SlotAccount).Translate(typeof(SecurityIdentifier)); } catch { throw new SlotRefusal("RUNNER_SLOT_ACCOUNT_MISSING"); }
  }
  public IntPtr Token { get { return token; } }
  public string Desktop { get { return ""; } }
  public string RootSddl { get { return RunnerSlotCore.RootSddl(sid); } }
  public string WritableSddl { get { return RunnerSlotCore.WritableSddl(sid); } }
  bool ProfileExists() { using (RegistryKey k = Registry.LocalMachine.OpenSubKey(ProfileList + sid)) return k != null; }
  // Sets a new random password (nobody keeps it) and logs on with it; a profile left by an earlier job or by the old service is
  // deleted first, so every job starts from the default profile.
  public static void SetPassword(string password) {
    UserInfo1003 u = new UserInfo1003(); u.Password = password; int err;
    if (NetUserSetInfo(null, RunnerSlotCore.SlotAccount, 1003, ref u, out err) != 0) throw new SlotRefusal("RUNNER_SLOT_PASSWORD_NOT_SET");
  }
  public void Begin(string slotDir, int sequence) {
    if (ProfileExists()) DeleteProfileW(sid, null, null);
    if (ProfileExists()) throw new SlotRefusal("RUNNER_SLOT_PROFILE_LEFTOVER");
    string password = RunnerSlotCore.NewPassword();
    SetPassword(password);
    if (!LogonUserW(RunnerSlotCore.SlotAccount, ".", password, 5, 0, out token)) { token = IntPtr.Zero; throw new SlotRefusal("RUNNER_SLOT_LOGON_FAILED"); }
    password = null;
    ProfileInfo p = new ProfileInfo(); p.Size = Marshal.SizeOf(typeof(ProfileInfo)); p.Flags = 1; p.UserName = RunnerSlotCore.SlotAccount;   // PI_NOUI
    if (!LoadUserProfileW(token, ref p)) throw new SlotRefusal("RUNNER_SLOT_PROFILE_NOT_LOADED");
    profile = p.Profile;
  }
  public IDictionary Environment() {
    IntPtr block;
    if (!CreateEnvironmentBlock(out block, token, false)) throw new SlotRefusal("RUNNER_SLOT_ENVIRONMENT_UNREADABLE");
    try { return RunnerSlotNative.ParseEnvironmentBlock(block); } finally { DestroyEnvironmentBlock(block); }
  }
  public bool End() {
    if (profile != IntPtr.Zero) { UnloadUserProfile(token, profile); profile = IntPtr.Zero; }
    if (token != IntPtr.Zero) { CloseHandle(token); token = IntPtr.Zero; }
    if (ProfileExists()) DeleteProfileW(sid, null, null);
    return !ProfileExists();
  }
}

// Native file and process work: \\?\ paths (a runner body is deeper than MAX_PATH), never through a reparse point.
public static class RunnerSlotNative {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct FindData { public uint Attributes, CreatedLow, CreatedHigh, AccessedLow, AccessedHigh, WrittenLow, WrittenHigh; public uint SizeHigh, SizeLow, Reserved0, Reserved1; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)] public string AlternateName; }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr FindFirstFileW(string name, out FindData data);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool FindNextFileW(IntPtr find, out FindData data);
  [DllImport("kernel32.dll")] static extern bool FindClose(IntPtr find);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateDirectoryW(string path, ref WhimwrenCompanionJobHost.SecurityAttributes security);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateHardLinkW(string link, string existing, IntPtr reserved);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CopyFileW(string from, string to, bool failIfExists);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool MoveFileExW(string from, string to, uint flags);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern uint GetFileAttributesW(string path);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateFileW(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetFileInformationByHandle(IntPtr h, int cls, ref uint info, uint size);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint revision, out IntPtr descriptor, IntPtr size);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, string env, string dir, ref WhimwrenCompanionJobHost.StartupEx si, out WhimwrenCompanionJobHost.ProcessInfo pi);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessAsUserW(IntPtr token, string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, string env, string dir, ref WhimwrenCompanionJobHost.StartupEx si, out WhimwrenCompanionJobHost.ProcessInfo pi);
  [StructLayout(LayoutKind.Sequential)] struct LuidAndAttributes { public long Luid; public uint Attributes; }
  [StructLayout(LayoutKind.Sequential)] struct TokenPrivilege { public uint Count; public LuidAndAttributes Privilege; }
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool LookupPrivilegeValueW(string system, string name, out long luid);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, ref TokenPrivilege state, uint length, IntPtr previous, IntPtr returned);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  const uint Invalid = 0xFFFFFFFF;
  const uint ReparsePoint = 0x400, DirectoryAttribute = 0x10;

  public static string Long(string path) { return path.StartsWith(@"\\?\") ? path : @"\\?\" + path; }
  public static bool Exists(string path) { return GetFileAttributesW(Long(path)) != Invalid; }
  static bool IsDirectory(string path) { uint a = GetFileAttributesW(Long(path)); return a != Invalid && (a & DirectoryAttribute) != 0 && (a & ReparsePoint) == 0; }

  // A new directory with its final security descriptor from the start (null: inherited). It must not exist before.
  public static void NewDirectory(string path, string sddl) {
    WhimwrenCompanionJobHost.SecurityAttributes sa = new WhimwrenCompanionJobHost.SecurityAttributes();
    sa.Size = (uint)Marshal.SizeOf(typeof(WhimwrenCompanionJobHost.SecurityAttributes));
    IntPtr sd = IntPtr.Zero;
    try {
      if (sddl != null) { if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sd, IntPtr.Zero)) throw new SlotRefusal("RUNNER_SLOT_SDDL_REFUSED"); sa.Descriptor = sd; }
      if (!CreateDirectoryW(Long(path), ref sa)) throw new SlotRefusal("RUNNER_SLOT_DIRECTORY_NOT_CREATED");
    } finally { if (sd != IntPtr.Zero) LocalFree(sd); }
  }
  public static void EnsureDirectory(string path) { if (!IsDirectory(path)) NewDirectory(path, null); }

  // (name, attributes) of a directory's entries, without . and ..
  public static List<KeyValuePair<string, uint>> Entries(string dir) {
    List<KeyValuePair<string, uint>> list = new List<KeyValuePair<string, uint>>();
    FindData f;
    IntPtr h = FindFirstFileW(Long(dir) + @"\*", out f);
    if (h == new IntPtr(-1)) { if (Marshal.GetLastWin32Error() == 2) return list; throw new SlotRefusal("RUNNER_SLOT_DIRECTORY_UNREADABLE"); }
    try {
      do { if (f.Name != "." && f.Name != "..") list.Add(new KeyValuePair<string, uint>(f.Name, f.Attributes)); } while (FindNextFileW(h, out f));
    } finally { FindClose(h); }
    return list;
  }

  // Every file of the body hard-linked into the job root (directories made new, inheriting the job root's ACL). A hard link is the
  // same file: it keeps the body's read-only security descriptor.
  public static void LinkTree(string from, string to) {
    foreach (KeyValuePair<string, uint> e in Entries(from)) {
      string a = from + "\\" + e.Key, b = to + "\\" + e.Key;
      if ((e.Value & ReparsePoint) != 0) throw new SlotRefusal("RUNNER_SLOT_BODY_REPARSE_POINT");
      if ((e.Value & DirectoryAttribute) != 0) { EnsureDirectory(b); LinkTree(a, b); }
      else if (!CreateHardLinkW(Long(b), Long(a), IntPtr.Zero)) throw new SlotRefusal("RUNNER_SLOT_BODY_NOT_LINKED");
    }
  }
  public static void CopyTree(string from, string to) {
    foreach (KeyValuePair<string, uint> e in Entries(from)) {
      string a = from + "\\" + e.Key, b = to + "\\" + e.Key;
      if ((e.Value & ReparsePoint) != 0) throw new SlotRefusal("RUNNER_SLOT_CARRIER_REPARSE_POINT");
      if ((e.Value & DirectoryAttribute) != 0) { NewDirectory(b, null); CopyTree(a, b); }
      else if (!CopyFileW(Long(a), Long(b), true)) throw new SlotRefusal("RUNNER_SLOT_BODY_NOT_COPIED");
    }
  }

  // Deletes a tree without following any reparse point (a link is deleted, never what it points to); read-only files too (POSIX
  // delete, ignoring the read-only attribute: a hard-linked body file loses only this name). True when nothing of it is left; what
  // another process still holds open (an antivirus scan of a new file) is tried again, as rimraf does on Windows (10 times, 100 ms).
  public static bool DeleteTree(string path) {
    if (!Path.IsPathRooted(path) || path.StartsWith(@"\\")) return false;
    for (int attempt = 0; ; attempt++) {
      DeleteOnce(path);
      if (Gone(path)) return true;
      if (attempt == 10) return false;
      Thread.Sleep(100);
    }
  }
  // gone: the name is not found (a name pending deletion, or one that cannot be read, is not gone)
  static bool Gone(string path) {
    if (GetFileAttributesW(Long(path)) != Invalid) return false;
    int error = Marshal.GetLastWin32Error();
    return error == 2 || error == 3;
  }
  static void DeleteOnce(string path) {
    uint a = GetFileAttributesW(Long(path));
    if (a == Invalid) return;
    if ((a & DirectoryAttribute) != 0 && (a & ReparsePoint) == 0) {
      List<KeyValuePair<string, uint>> entries;
      try { entries = Entries(path); } catch (SlotRefusal) { return; }
      foreach (KeyValuePair<string, uint> e in entries) DeleteOnce(path + "\\" + e.Key);
    }
    DeleteOne(path);
  }
  static void DeleteOne(string path) {
    // DELETE, share all, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT
    IntPtr h = CreateFileW(Long(path), 0x10000, 7, IntPtr.Zero, 3, 0x02000000 | 0x00200000, IntPtr.Zero);
    if (h == new IntPtr(-1)) return;
    try { uint flags = 0x1 | 0x2 | 0x10; SetFileInformationByHandle(h, 21, ref flags, 4); } finally { CloseHandle(h); }   // FileDispositionInfoEx
  }
  // Numbered job roots an earlier run left (a stopped service, a crash): deleted before a new job. True when none is left.
  public static bool RemoveLeftoverRoots(string slotDir) {
    bool clean = true;
    foreach (KeyValuePair<string, uint> e in Entries(slotDir)) if (Regex.IsMatch(e.Key, @"\A[0-9]+\z") && !DeleteTree(slotDir + "\\" + e.Key)) clean = false;
    return clean;
  }

  public static IDictionary ParseEnvironmentBlock(IntPtr block) {
    Hashtable env = new Hashtable(StringComparer.OrdinalIgnoreCase);
    for (int offset = 0; ; ) {
      string s = Marshal.PtrToStringUni(new IntPtr(block.ToInt64() + offset));
      if (string.IsNullOrEmpty(s)) break;
      offset += (s.Length + 1) * 2;
      int eq = s.IndexOf('=', 1);
      if (eq > 0) env[s.Substring(0, eq)] = s.Substring(eq + 1);
    }
    return env;
  }

  public static void EnablePrivileges(params string[] names) {
    IntPtr token;
    if (!OpenProcessToken(GetCurrentProcess(), 0x20 | 0x8, out token)) return;   // ADJUST_PRIVILEGES | QUERY
    try {
      foreach (string n in names) {
        long luid; if (!LookupPrivilegeValueW(null, n, out luid)) continue;
        TokenPrivilege tp = new TokenPrivilege(); tp.Count = 1; tp.Privilege.Luid = luid; tp.Privilege.Attributes = 2;   // SE_PRIVILEGE_ENABLED
        AdjustTokenPrivileges(token, false, ref tp, (uint)Marshal.SizeOf(typeof(TokenPrivilege)), IntPtr.Zero, IntPtr.Zero);
      }
    } finally { CloseHandle(token); }
  }

  public sealed class JobRun { public bool Started, ExitKnown, TreeZero; public uint Exit; public string Failure; }

  // One process started suspended directly inside a new KILL_ON_JOB_CLOSE job (CompanionJobHost's recipe: the job list attribute, the
  // kernel's "in job" answer before it runs, the drain after), stdin NUL, stdout and stderr to the log file. Waits until it exits
  // (or the job is terminated through onJob's handle), then terminates the job and waits until no process of it is left.
  public static JobRun RunInJob(IntPtr token, string app, string commandLine, string environment, string directory, string log, bool append, string desktop, Action<IntPtr> onJob) {
    JobRun run = new JobRun();
    IntPtr job = IntPtr.Zero, input = IntPtr.Zero, output = IntPtr.Zero, attributes = IntPtr.Zero, handles = IntPtr.Zero, jobs = IntPtr.Zero;
    bool attributesReady = false;
    WhimwrenCompanionJobHost.ProcessInfo p = new WhimwrenCompanionJobHost.ProcessInfo();
    try {
      job = WhimwrenCompanionJobHost.CreateJobObjectW(IntPtr.Zero, null);
      if (job == IntPtr.Zero) throw new SlotRefusal("RUNNER_SLOT_JOB_CREATE_FAILED");
      WhimwrenCompanionJobHost.Limits limits = new WhimwrenCompanionJobHost.Limits(); limits.Basic.Flags = 0x2000 | 0x400;   // KILL_ON_JOB_CLOSE | DIE_ON_UNHANDLED_EXCEPTION
      if (!WhimwrenCompanionJobHost.SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(WhimwrenCompanionJobHost.Limits)))) throw new SlotRefusal("RUNNER_SLOT_JOB_LIMIT_FAILED");
      if (onJob != null) onJob(job);
      input = WhimwrenCompanionJobHost.Inheritable(IntPtr.Zero, 0x80000000);
      WhimwrenCompanionJobHost.SecurityAttributes inherit = new WhimwrenCompanionJobHost.SecurityAttributes();
      inherit.Size = (uint)Marshal.SizeOf(typeof(WhimwrenCompanionJobHost.SecurityAttributes)); inherit.Inherit = true;
      // append: FILE_APPEND_DATA | SYNCHRONIZE, OPEN_ALWAYS; else GENERIC_WRITE, CREATE_ALWAYS. Readers may share it.
      output = WhimwrenCompanionJobHost.CreateFileW(Long(log), append ? 0x00100004u : 0x40000000u, 1 | 2, ref inherit, append ? 4u : 2u, 0x80, IntPtr.Zero);
      if (output == new IntPtr(-1)) { output = IntPtr.Zero; throw new SlotRefusal("RUNNER_SLOT_LOG_NOT_OPENED"); }
      IntPtr size = IntPtr.Zero;
      WhimwrenCompanionJobHost.InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
      if (size == IntPtr.Zero) throw new SlotRefusal("RUNNER_SLOT_ATTRIBUTES_FAILED");
      attributes = Marshal.AllocHGlobal(size);
      if (!WhimwrenCompanionJobHost.InitializeProcThreadAttributeList(attributes, 2, 0, ref size)) throw new SlotRefusal("RUNNER_SLOT_ATTRIBUTES_FAILED");
      attributesReady = true;
      handles = Marshal.AllocHGlobal(2 * IntPtr.Size); Marshal.WriteIntPtr(handles, 0, input); Marshal.WriteIntPtr(handles, IntPtr.Size, output);
      if (!WhimwrenCompanionJobHost.UpdateProcThreadAttribute(attributes, 0, new IntPtr(0x20002), handles, new IntPtr(2 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) throw new SlotRefusal("RUNNER_SLOT_HANDLE_LIST_FAILED");
      jobs = Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(jobs, job);
      if (!WhimwrenCompanionJobHost.UpdateProcThreadAttribute(attributes, 0, new IntPtr(0x2000D), jobs, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) throw new SlotRefusal("RUNNER_SLOT_JOB_LIST_FAILED");
      WhimwrenCompanionJobHost.StartupEx start = new WhimwrenCompanionJobHost.StartupEx();
      start.Basic.Size = (uint)Marshal.SizeOf(typeof(WhimwrenCompanionJobHost.StartupEx)); start.Basic.Flags = 0x100 | 1; start.Basic.Show = 0;
      start.Basic.Desktop = desktop; start.Basic.Input = input; start.Basic.Output = output; start.Basic.Error = output; start.Attributes = attributes;
      // CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW
      uint flags = 4 | 0x400 | 0x80000 | 0x08000000;
      bool created = token == IntPtr.Zero
        ? CreateProcessW(app, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, true, flags, environment, directory, ref start, out p)
        : CreateProcessAsUserW(token, app, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, true, flags, environment, directory, ref start, out p);
      if (!created) { p = new WhimwrenCompanionJobHost.ProcessInfo(); throw new SlotRefusal("RUNNER_SLOT_PROCESS_NOT_CREATED"); }
      bool inJob;
      if (!WhimwrenCompanionJobHost.IsProcessInJob(p.Process, job, out inJob) || !inJob) { WhimwrenCompanionJobHost.TerminateProcess(p.Process, 120); throw new SlotRefusal("RUNNER_SLOT_JOB_UNCONFIRMED"); }
      if (WhimwrenCompanionJobHost.ResumeThread(p.Thread) == 0xFFFFFFFF) throw new SlotRefusal("RUNNER_SLOT_RESUME_FAILED");
      run.Started = true;
      if (WhimwrenCompanionJobHost.WaitForSingleObject(p.Process, 0xFFFFFFFF) != 0) throw new SlotRefusal("RUNNER_SLOT_WAIT_UNCONFIRMED");
    } catch (SlotRefusal r) { run.Failure = r.Code; } catch { run.Failure = "RUNNER_SLOT_LAUNCH_UNCONFIRMED"; }
    finally {
      uint active, total;
      if (job != IntPtr.Zero && p.Process != IntPtr.Zero) run.TreeZero = WhimwrenCompanionJobHost.Drain(job, p.Process, 91, out run.Exit, out run.ExitKnown, out active, out total);
      else if (job != IntPtr.Zero) { WhimwrenCompanionJobHost.Accounting none; run.TreeZero = WhimwrenCompanionJobHost.Query(job, out none) && none.ActiveProcesses == 0; }
      if (attributesReady) WhimwrenCompanionJobHost.DeleteProcThreadAttributeList(attributes);
      if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
      if (handles != IntPtr.Zero) Marshal.FreeHGlobal(handles);
      if (jobs != IntPtr.Zero) Marshal.FreeHGlobal(jobs);
      if (p.Thread != IntPtr.Zero) CloseHandle(p.Thread);
      if (p.Process != IntPtr.Zero) CloseHandle(p.Process);
      if (input != IntPtr.Zero) CloseHandle(input);
      if (output != IntPtr.Zero) CloseHandle(output);
      if (onJob != null) onJob(IntPtr.Zero);
      if (job != IntPtr.Zero) CloseHandle(job);
    }
    return run;
  }
}

// One runner job (verb --launch): PLAN §2.2 Windows steps 2-5.
public static class RunnerSlotJob {
  public static int Launch(string json, string slotsRoot, ISlotIdentity identity, TextWriter output) {
    RunnerSlotLaunch spec;
    try { spec = RunnerSlotCore.ParseLaunch(json, slotsRoot); } catch (SlotRefusal r) { output.WriteLine(RunnerSlotCore.Refused(RunnerSlotCore.ReportContract, r.Code)); return 2; }
    string slotDir = slotsRoot + "\\" + spec.Slot, code = null;
    RunnerSlotNative.JobRun run = new RunnerSlotNative.JobRun();
    bool begun = false, profileRemoved = true, rootRemoved = false;
    try {
      RunnerSlotNative.EnsureDirectory(slotDir);
      if (!RunnerSlotNative.RemoveLeftoverRoots(slotDir)) throw new SlotRefusal("RUNNER_SLOT_LEFTOVER_ROOT");
      if (!RunnerSlotNative.Exists(spec.Body + @"\bin\Runner.Listener.exe")) throw new SlotRefusal("RUNNER_SLOT_BODY_MISSING");
      begun = true;
      identity.Begin(slotDir, spec.Sequence);
      RunnerSlotNative.NewDirectory(spec.JobRoot, identity.RootSddl);
      RunnerSlotNative.NewDirectory(spec.JobRoot + @"\_work", identity.WritableSddl);
      RunnerSlotNative.NewDirectory(RunnerSlotCore.WorkTemp(spec.JobRoot), null);
      RunnerSlotNative.NewDirectory(RunnerSlotCore.NpmCache(spec.JobRoot), null);
      RunnerSlotNative.NewDirectory(spec.JobRoot + @"\_diag", identity.WritableSddl);
      RunnerSlotNative.LinkTree(spec.Body, spec.JobRoot);
      string env = RunnerSlotCore.EnvironmentBlock(RunnerSlotCore.RunnerEnvironment(identity.Environment(), spec.Environment));
      run = RunnerSlotNative.RunInJob(identity.Token, RunnerSlotCore.Listener(spec.JobRoot), RunnerSlotCore.CommandLine(spec.JobRoot), env, spec.JobRoot,
        slotDir + @"\job.log", false, identity.Desktop, null);
      code = run.Failure;
    } catch (SlotRefusal r) { code = r.Code; } catch { code = "RUNNER_SLOT_LAUNCH_UNCONFIRMED"; }
    finally {
      if (begun) { try { profileRemoved = identity.End(); } catch { profileRemoved = false; } }
      try { rootRemoved = RunnerSlotNative.DeleteTree(spec.JobRoot); } catch { rootRemoved = false; }
    }
    bool treeZero = run.Started ? run.TreeZero : true;
    if (code == null && !treeZero) code = "RUNNER_SLOT_TREE_NOT_ZERO";
    if (code == null && !profileRemoved) code = "RUNNER_SLOT_PROFILE_NOT_REMOVED";
    if (code == null && !rootRemoved) code = "RUNNER_SLOT_ROOT_NOT_REMOVED";
    if (code == null && (!run.ExitKnown || run.Exit != 0)) code = "RUNNER_SLOT_RUNNER_EXIT";
    Dictionary<string, object> report = new Dictionary<string, object>();
    report["contract"] = RunnerSlotCore.ReportContract; report["ok"] = code == null; report["code"] = code; report["slot"] = spec.Slot; report["sequence"] = spec.Sequence;
    report["started"] = run.Started; report["exitCode"] = run.ExitKnown ? (object)(long)run.Exit : null; report["treeZero"] = treeZero;
    report["rootRemoved"] = rootRemoved; report["profileRemoved"] = profileRemoved; report["commandLine"] = RunnerSlotCore.CommandLine(spec.JobRoot);
    output.WriteLine(RunnerSlotCore.Json(report));
    return code == null ? 0 : 1;
  }
}

// The slot's old runner service (verbs --old-service, --old-service-disable, --old-service-restore). Read, disabled and stopped, or
// given back: never deleted, never reconfigured otherwise; a Runner.Worker of it is looked at, never ended.
public static class OldRunnerService {
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr OpenSCManagerW(string machine, string db, uint access);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr OpenServiceW(IntPtr scm, string name, uint access);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool ChangeServiceConfigW(IntPtr service, uint type, uint start, uint error, string binary, string group, IntPtr tag, string dependencies, string account, string password, string display);
  [DllImport("advapi32.dll")] static extern bool CloseServiceHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool QueryFullProcessImageNameW(IntPtr process, int flags, StringBuilder name, ref int size);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  const uint NoChange = 0xFFFFFFFF;
  const string Services = @"SYSTEM\CurrentControlSet\Services\";

  static string StateFile(string slotsRoot, string slot) { return slotsRoot + "\\" + slot + @"\state.json"; }
  static object Value(string service, string name) { using (RegistryKey k = Registry.LocalMachine.OpenSubKey(Services + service)) return k == null ? null : k.GetValue(name, null, RegistryValueOptions.DoNotExpandEnvironmentNames); }

  public static string Find(out string slot, out string code) {
    List<KeyValuePair<string, string>> all = new List<KeyValuePair<string, string>>();
    foreach (ServiceController s in ServiceController.GetServices()) {
      using (s) if (s.ServiceName.StartsWith(RunnerSlotCore.ServicePrefix, StringComparison.Ordinal)) all.Add(new KeyValuePair<string, string>(s.ServiceName, Value(s.ServiceName, "ObjectName") as string));
    }
    return RunnerSlotCore.OldServiceOf(all, out slot, out code);
  }
  static string Named(string json) {
    Dictionary<string, object> d = RunnerSlotCore.ParseObject(json, "RUNNER_SLOT_REQUEST_REFUSED");
    string slot, code, service = Find(out slot, out code);
    object asked; d.TryGetValue("service", out asked);
    if (d.Count != 1 || service == null || (asked as string) != service) throw new SlotRefusal("RUNNER_SLOT_SERVICE_REFUSED");
    return service;
  }
  static bool Busy(string serviceRoot) {
    if (serviceRoot == null) return false;
    foreach (Process p in Process.GetProcessesByName("Runner.Worker")) {
      using (p) {
        IntPtr h = OpenProcess(0x1000, false, p.Id);   // PROCESS_QUERY_LIMITED_INFORMATION
        if (h == IntPtr.Zero) continue;
        try {
          StringBuilder b = new StringBuilder(1024); int n = b.Capacity;
          if (QueryFullProcessImageNameW(h, 0, b, ref n) && b.ToString(0, n).StartsWith(serviceRoot + "\\", StringComparison.OrdinalIgnoreCase)) return true;
        } finally { CloseHandle(h); }
      }
    }
    return false;
  }
  public static string Read(string slotsRoot) {
    Dictionary<string, object> d = new Dictionary<string, object>();
    string slot, code, service = Find(out slot, out code);
    d["ok"] = true; d["slot"] = slot; d["service"] = service; d["code"] = code;
    if (service == null) return RunnerSlotCore.Json(d);
    using (ServiceController sc = new ServiceController(service)) d["state"] = RunnerSlotCore.StateName(sc.Status.ToString());
    object start = Value(service, "Start");
    d["startType"] = RunnerSlotCore.StartTypeName(start is int ? (int)start : -1);
    d["busy"] = Busy(RunnerSlotCore.ServiceRootOf(Value(service, "ImagePath") as string));
    d["disabledBySupervisor"] = File.Exists(StateFile(slotsRoot, slot));
    string[] env = Value(service, "Environment") as string[];
    d["environment"] = env ?? new string[0];
    return RunnerSlotCore.Json(d);
  }
  static void Configure(string service, uint start, string account, string password) {
    IntPtr scm = OpenSCManagerW(null, null, 1);
    if (scm == IntPtr.Zero) throw new SlotRefusal("RUNNER_SLOT_SCM_UNAVAILABLE");
    try {
      IntPtr h = OpenServiceW(scm, service, 0x2 | 0x1);   // SERVICE_CHANGE_CONFIG | SERVICE_QUERY_CONFIG
      if (h == IntPtr.Zero) throw new SlotRefusal("RUNNER_SLOT_SERVICE_UNAVAILABLE");
      try { if (!ChangeServiceConfigW(h, NoChange, start, NoChange, null, null, IntPtr.Zero, null, account, password, null)) throw new SlotRefusal("RUNNER_SLOT_SERVICE_NOT_CONFIGURED"); }
      finally { CloseServiceHandle(h); }
    } finally { CloseServiceHandle(scm); }
  }
  // Remembers the start type (once: the first disable), disables the service, then stops it when no job of it runs.
  public static string Disable(string slotsRoot, string json) {
    string service = Named(json), slot = service.Substring(RunnerSlotCore.ServicePrefix.Length), file = StateFile(slotsRoot, slot);
    RunnerSlotNative.EnsureDirectory(slotsRoot + "\\" + slot);
    if (!File.Exists(file)) {
      object start = Value(service, "Start");
      Dictionary<string, object> s = new Dictionary<string, object>(); s["contract"] = RunnerSlotCore.StateContract; s["service"] = service; s["startType"] = start is int ? (int)start : 3;
      File.WriteAllText(file, RunnerSlotCore.Json(s));
    }
    Configure(service, 4, null, null);
    Dictionary<string, object> d = new Dictionary<string, object>(); d["ok"] = true; d["service"] = service; d["code"] = null;
    if (Busy(RunnerSlotCore.ServiceRootOf(Value(service, "ImagePath") as string))) { d["ok"] = false; d["code"] = "RUNNER_SLOT_OLD_SERVICE_BUSY"; return RunnerSlotCore.Json(d); }
    using (ServiceController sc = new ServiceController(service)) {
      if (sc.Status != ServiceControllerStatus.Stopped) {
        if (sc.Status != ServiceControllerStatus.StopPending) sc.Stop();
        // 20 s: Windows' own WaitToKillServiceTimeout default
        try { sc.WaitForStatus(ServiceControllerStatus.Stopped, TimeSpan.FromSeconds(20)); } catch (System.ServiceProcess.TimeoutException) { d["ok"] = false; d["code"] = "RUNNER_SLOT_OLD_SERVICE_NOT_STOPPED"; }
      }
    }
    return RunnerSlotCore.Json(d);
  }
  // The slot is off again: a new password for whimwren-runner and the service at once (the jobs changed it), its start type back, started.
  public static string Restore(string slotsRoot, string json) {
    string service = Named(json), slot = service.Substring(RunnerSlotCore.ServicePrefix.Length), file = StateFile(slotsRoot, slot);
    if (!File.Exists(file)) throw new SlotRefusal("RUNNER_SLOT_NOT_DISABLED_BY_SUPERVISOR");
    Dictionary<string, object> s = RunnerSlotCore.ParseObject(File.ReadAllText(file), "RUNNER_SLOT_STATE_UNREADABLE");
    object start; s.TryGetValue("startType", out start);
    if (!(start is int) || (int)start < 2 || (int)start > 4 || (s["service"] as string) != service) throw new SlotRefusal("RUNNER_SLOT_STATE_UNREADABLE");
    string account = Value(service, "ObjectName") as string, password = RunnerSlotCore.NewPassword();
    SlotAccountIdentity.SetPassword(password);
    Configure(service, (uint)(int)start, account, password);
    password = null;
    using (ServiceController sc = new ServiceController(service)) {
      if ((int)start != 4 && sc.Status == ServiceControllerStatus.Stopped) sc.Start();
    }
    File.Delete(file);
    Dictionary<string, object> d = new Dictionary<string, object>(); d["ok"] = true; d["service"] = service; d["code"] = null;
    return RunnerSlotCore.Json(d);
  }
}

// The runner body (verb --prepare-body): bin and externals of the carrier runner the first install expanded and checked against the
// pinned archive (its marker holds the archive's SHA-256), copied once into runner-bin\<that SHA-256> with a read-only ACL for
// whimwren-runner. Bodies of other versions are deleted (no job runs while the body is prepared).
public static class RunnerBody {
  static readonly string[] Parts = { "bin", "externals" };
  public static string Prepare(string carrier, string marker, string slotsRoot, string sddl) {
    string sha;
    try { sha = File.ReadAllText(marker).Trim(); } catch { throw new SlotRefusal("RUNNER_SLOT_CARRIER_MISSING"); }
    if (!RunnerSlotCore.Hex64.IsMatch(sha)) throw new SlotRefusal("RUNNER_SLOT_CARRIER_MISSING");
    foreach (string part in Parts) if (!Directory.Exists(carrier + "\\" + part)) throw new SlotRefusal("RUNNER_SLOT_CARRIER_MISSING");
    if (!File.Exists(carrier + @"\bin\Runner.Listener.exe")) throw new SlotRefusal("RUNNER_SLOT_CARRIER_MISSING");
    string bins = slotsRoot + @"\runner-bin", body = bins + "\\" + sha;
    RunnerSlotNative.EnsureDirectory(slotsRoot);
    RunnerSlotNative.EnsureDirectory(bins);
    foreach (KeyValuePair<string, uint> e in RunnerSlotNative.Entries(bins)) if (e.Key != sha) RunnerSlotNative.DeleteTree(bins + "\\" + e.Key);
    if (RunnerSlotNative.Exists(body)) return body;
    string partial = bins + @"\.partial-" + Guid.NewGuid().ToString("N");
    try {
      RunnerSlotNative.NewDirectory(partial, sddl);
      foreach (string part in Parts) { RunnerSlotNative.NewDirectory(partial + "\\" + part, null); RunnerSlotNative.CopyTree(carrier + "\\" + part, partial + "\\" + part); }
      Directory.Move(partial, body);
    } finally { RunnerSlotNative.DeleteTree(partial); }
    return body;
  }
}

public static class MachineDeny {
  public static void Apply(bool add) {
    SecurityIdentifier sid = SlotAccountIdentity.AccountSid();
    foreach (string[] t in RunnerSlotCore.DenyTargets) {
      DirectorySecurity s = Directory.GetAccessControl(t[0], AccessControlSections.Access);
      if (add) s.AddAccessRule(RunnerSlotCore.DenyRule(sid, t[1])); else s.RemoveAccessRuleSpecific(RunnerSlotCore.DenyRule(sid, t[1]));
      Directory.SetAccessControl(t[0], s);
    }
  }
}

// --operator-wsl: wsl.exe with the Owner's session token (WTSQueryUserToken: LocalSystem holds SeTcb), this process's stdin, stdout and
// stderr handed straight to it, its exit code this one's. The checks are RunnerSlotCore's; the slot profile is the resident's own
// node-profiles.json (upgrade\current.json names the resident), the Owner install\companion-account.json's operatorSid.
public static class RunnerSlotOperator {
  [StructLayout(LayoutKind.Sequential)] struct SessionInfo { public int SessionId; public IntPtr WinStationName; public int State; }
  [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSEnumerateSessionsW(IntPtr server, int reserved, int version, out IntPtr info, out int count);
  [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr memory);
  [DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSQueryUserToken(int session, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int cls, IntPtr info, int length, out int returned);
  [DllImport("userenv.dll", SetLastError = true)] static extern bool CreateEnvironmentBlock(out IntPtr block, IntPtr token, bool inherit);
  [DllImport("userenv.dll", SetLastError = true)] static extern bool DestroyEnvironmentBlock(IntPtr block);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessAsUserW(IntPtr token, string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref WhimwrenCompanionJobHost.StartupEx si, out WhimwrenCompanionJobHost.ProcessInfo pi);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

  static string SidOf(IntPtr token) {
    int length;
    GetTokenInformation(token, 1, IntPtr.Zero, 0, out length);   // TokenUser
    if (length <= 0) return null;
    IntPtr buffer = Marshal.AllocHGlobal(length);
    try { return GetTokenInformation(token, 1, buffer, length, out length) ? new SecurityIdentifier(Marshal.ReadIntPtr(buffer)).Value : null; }
    finally { Marshal.FreeHGlobal(buffer); }
  }

  // The Owner's session token (RunnerSlotCore.OperatorSession picks the session); the caller closes it.
  static IntPtr SessionToken(string sid) {
    IntPtr info; int count;
    if (!WTSEnumerateSessionsW(IntPtr.Zero, 0, 1, out info, out count)) throw new SlotRefusal("RUNNER_SLOT_OPERATOR_SESSIONS_UNREADABLE");
    List<int> ids = new List<int>(); List<string> sids = new List<string>(); List<bool> active = new List<bool>();
    try {
      int size = Marshal.SizeOf(typeof(SessionInfo));
      for (int i = 0; i < count; i++) {
        SessionInfo s = (SessionInfo)Marshal.PtrToStructure(new IntPtr(info.ToInt64() + i * size), typeof(SessionInfo));
        if (s.State != 0 && s.State != 4) continue;   // WTSActive, WTSDisconnected
        IntPtr token;
        if (!WTSQueryUserToken(s.SessionId, out token)) continue;
        try { ids.Add(s.SessionId); sids.Add(SidOf(token)); active.Add(s.State == 0); } finally { CloseHandle(token); }
      }
    } finally { WTSFreeMemory(info); }
    int chosen = RunnerSlotCore.OperatorSession(ids.ToArray(), sids.ToArray(), active.ToArray(), sid);
    IntPtr owner;
    if (!WTSQueryUserToken(chosen, out owner)) throw new SlotRefusal("RUNNER_SLOT_OPERATOR_NOT_LOGGED_ON");
    return owner;
  }

  static List<string> Distributions(string root) {
    try {
      Dictionary<string, object> current = RunnerSlotCore.ParseObject(File.ReadAllText(root + @"\upgrade\current.json"), "x");
      object g; current.TryGetValue("residentManifestSha256", out g);
      if (!(g is string) || !RunnerSlotCore.Hex64.IsMatch((string)g)) return new List<string>();
      return RunnerSlotCore.OperatorDistributions(File.ReadAllText(root + @"\resident\" + (string)g + @"\scripts\ci\self-hosted\node-profiles.json"), Environment.MachineName);
    } catch { return new List<string>(); }
  }

  public static int Run(string[] args) {
    // <root>\bin\WhimwrenRunnerSlots.exe
    string root = Path.GetDirectoryName(Path.GetDirectoryName(Path.GetFullPath(System.Reflection.Assembly.GetEntryAssembly().Location)));
    string commandLine = RunnerSlotCore.OperatorCommandLine(args, Distributions(root));
    string account;
    try { account = File.ReadAllText(root + @"\install\companion-account.json"); } catch { throw new SlotRefusal("RUNNER_SLOT_OPERATOR_UNKNOWN"); }
    string sid = RunnerSlotCore.OperatorSid(account);
    RunnerSlotNative.EnablePrivileges("SeTcbPrivilege", "SeAssignPrimaryTokenPrivilege", "SeIncreaseQuotaPrivilege");
    IntPtr token = SessionToken(sid), environment = IntPtr.Zero, attributes = IntPtr.Zero, handles = IntPtr.Zero;
    bool attributesReady = false;
    WhimwrenCompanionJobHost.ProcessInfo p = new WhimwrenCompanionJobHost.ProcessInfo();
    try {
      if (!CreateEnvironmentBlock(out environment, token, false)) throw new SlotRefusal("RUNNER_SLOT_OPERATOR_ENVIRONMENT_FAILED");
      IntPtr input = WhimwrenCompanionJobHost.Inheritable(WhimwrenCompanionJobHost.GetStdHandle(-10), 0x80000000);
      IntPtr output = WhimwrenCompanionJobHost.Inheritable(WhimwrenCompanionJobHost.GetStdHandle(-11), 0x40000000);
      IntPtr error = WhimwrenCompanionJobHost.Inheritable(WhimwrenCompanionJobHost.GetStdHandle(-12), 0x40000000);
      List<IntPtr> list = new List<IntPtr>();
      foreach (IntPtr h in new[] { input, output, error }) if (!list.Contains(h)) list.Add(h);
      IntPtr size = IntPtr.Zero;
      WhimwrenCompanionJobHost.InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
      if (size == IntPtr.Zero) throw new SlotRefusal("RUNNER_SLOT_ATTRIBUTES_FAILED");
      attributes = Marshal.AllocHGlobal(size);
      if (!WhimwrenCompanionJobHost.InitializeProcThreadAttributeList(attributes, 1, 0, ref size)) throw new SlotRefusal("RUNNER_SLOT_ATTRIBUTES_FAILED");
      attributesReady = true;
      handles = Marshal.AllocHGlobal(list.Count * IntPtr.Size);
      for (int i = 0; i < list.Count; i++) Marshal.WriteIntPtr(handles, i * IntPtr.Size, list[i]);
      if (!WhimwrenCompanionJobHost.UpdateProcThreadAttribute(attributes, 0, new IntPtr(0x20002), handles, new IntPtr(list.Count * IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) throw new SlotRefusal("RUNNER_SLOT_HANDLE_LIST_FAILED");
      WhimwrenCompanionJobHost.StartupEx start = new WhimwrenCompanionJobHost.StartupEx();
      start.Basic.Size = (uint)Marshal.SizeOf(typeof(WhimwrenCompanionJobHost.StartupEx)); start.Basic.Flags = 0x100 | 1; start.Basic.Show = 0;
      start.Basic.Desktop = @"winsta0\default"; start.Basic.Input = input; start.Basic.Output = output; start.Basic.Error = error; start.Attributes = attributes;
      // CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW; it stays in this process's job (the service's)
      if (!CreateProcessAsUserW(token, RunnerSlotCore.WslExe, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, true, 0x400 | 0x80000 | 0x08000000, environment,
        Environment.GetFolderPath(Environment.SpecialFolder.System), ref start, out p)) { p = new WhimwrenCompanionJobHost.ProcessInfo(); throw new SlotRefusal("RUNNER_SLOT_OPERATOR_NOT_STARTED"); }
      if (WhimwrenCompanionJobHost.WaitForSingleObject(p.Process, 0xFFFFFFFF) != 0) throw new SlotRefusal("RUNNER_SLOT_OPERATOR_WAIT_UNCONFIRMED");
      uint exit;
      if (!WhimwrenCompanionJobHost.GetExitCodeProcess(p.Process, out exit)) throw new SlotRefusal("RUNNER_SLOT_OPERATOR_WAIT_UNCONFIRMED");
      return (int)exit;
    } finally {
      if (attributesReady) WhimwrenCompanionJobHost.DeleteProcThreadAttributeList(attributes);
      if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
      if (handles != IntPtr.Zero) Marshal.FreeHGlobal(handles);
      if (p.Thread != IntPtr.Zero) CloseHandle(p.Thread);
      if (p.Process != IntPtr.Zero) CloseHandle(p.Process);
      if (environment != IntPtr.Zero) DestroyEnvironmentBlock(environment);
      CloseHandle(token);
    }
  }
}

public sealed class WhimwrenRunnerSlots : ServiceBase {
  // B7-4b (PLAN-489152fa-B7-4b section 3.1): machine names are written once, as the Whimwren name; the brand is read from
  // the root this program runs in and the old name is derived. One copy per file, held identical by whimwren-node-rename.test.mjs.
  static string NodeName(string name, string brand = null) {
    if (brand == null) brand = (AppDomain.CurrentDomain.BaseDirectory ?? string.Empty).IndexOf("\\WhimwrenIndependentCI\\", StringComparison.OrdinalIgnoreCase) >= 0 ? "whimwren" : "clued";
    if (brand == "whimwren") return name;
    return name.Replace("WHIMWREN", "CLUED").Replace("Whimwren", "Clued").Replace("whimwren", "clued");
  }
  readonly string root;
  readonly ManualResetEvent stopping = new ManualResetEvent(false);
  readonly object gate = new object();
  IntPtr job = IntPtr.Zero;
  Thread loop;
  public WhimwrenRunnerSlots(string root) { this.root = root; ServiceName = NodeName("WhimwrenRunnerSlots"); CanStop = true; CanShutdown = true; AutoLog = false; }
  protected override void OnStart(string[] args) { loop = new Thread(Loop); loop.IsBackground = true; loop.Start(); }
  protected override void OnStop() { Halt(); }
  protected override void OnShutdown() { Halt(); }
  void Halt() {
    stopping.Set();
    lock (gate) if (job != IntPtr.Zero) WhimwrenCompanionJobHost.TerminateJobObject(job, 1);
    if (loop != null) loop.Join(60000);
  }
  void Note(string line) {
    try { File.AppendAllText(RunnerSlotCore.SlotsRoot + @"\supervisor.log", DateTime.UtcNow.ToString("o") + " " + line + "\r\n"); } catch { }
  }
  void Loop() {
    int failures = 0;
    while (!stopping.WaitOne(0)) {
      DateTime began = DateTime.UtcNow;
      string code = RunOnce();
      if ((DateTime.UtcNow - began).TotalMinutes >= 10) failures = 0;
      int wait = code == null ? 0 : RunnerSlotCore.BackoffSeconds(++failures);
      if (code == null) failures = 0; else Note("child " + code + ", again in " + wait + " s");
      stopping.WaitOne(wait * 1000);
    }
  }
  // The resident's runner-slot.mjs, checked against its installed manifest, with the package's node, in a job object of its own.
  string RunOnce() {
    string residentSha, entry;
    try {
      byte[] manifest = File.ReadAllBytes(root + @"\config\resident-installed-manifest.json");
      string current = File.ReadAllText(root + @"\upgrade\current.json");
      Dictionary<string, object> cur = RunnerSlotCore.ParseObject(current, "RUNNER_SLOT_RESIDENT_UNREADABLE");
      object g; cur.TryGetValue("residentManifestSha256", out g);
      if (!(g is string) || !RunnerSlotCore.Hex64.IsMatch((string)g)) return "RUNNER_SLOT_RESIDENT_UNREADABLE";
      entry = root + @"\resident\" + (string)g + @"\src\runner-slot.mjs";
      string refused = RunnerSlotCore.CheckEntry(current, manifest, File.Exists(entry) ? File.ReadAllBytes(entry) : null, out residentSha);
      if (refused != null) return refused;
      RunnerSlotNative.EnsureDirectory(RunnerSlotCore.SlotsRoot);
    } catch (SlotRefusal r) { return r.Code; } catch { return "RUNNER_SLOT_ENTRY_UNREADABLE"; }
    string node = root + @"\runtime\node.exe";
    string cmd = "\"" + node + "\" \"" + entry + "\" --root \"" + root + "\" --slots \"" + RunnerSlotCore.SlotsRoot + "\"";
    RunnerSlotNative.JobRun run = RunnerSlotNative.RunInJob(IntPtr.Zero, node, cmd, null, @"C:\Windows\System32", RunnerSlotCore.SlotsRoot + @"\supervisor.log", true, null,
      h => { lock (gate) job = h; });
    if (run.Failure != null) return run.Failure;
    return run.ExitKnown && run.Exit == 0 ? null : "RUNNER_SLOT_CHILD_EXIT";
  }

  static string In() { return Console.In.ReadToEnd(); }
  static int Answer(string json) { Console.Out.WriteLine(json); return json.Contains("\"ok\":true") ? 0 : 1; }
  public static int Main(string[] args) {
    if (args.Length == 1 && !args[0].StartsWith("--")) {
      ServiceBase.Run(new WhimwrenRunnerSlots(RunnerSlotCore.Normalize(args[0])));
      return 0;
    }
    string verb = args.Length > 0 ? args[0] : "";
    try {
      if (verb == "--operator-wsl") return RunnerSlotOperator.Run(args);
      if (verb == "--deny-machine-writes" && args.Length == 2 && (args[1] == "add" || args[1] == "remove")) {
        MachineDeny.Apply(args[1] == "add");
        return Answer("{\"ok\":true,\"code\":null}");
      }
      if (args.Length != 2 || !string.Equals(RunnerSlotCore.Normalize(args[1]), RunnerSlotCore.SlotsRoot, StringComparison.OrdinalIgnoreCase)) throw new SlotRefusal("RUNNER_SLOT_USAGE");
      string slots = RunnerSlotCore.SlotsRoot;
      // LoadUserProfile, the logon token's process, deleting what a job left whatever its ACL
      RunnerSlotNative.EnablePrivileges("SeAssignPrimaryTokenPrivilege", "SeIncreaseQuotaPrivilege", "SeBackupPrivilege", "SeRestorePrivilege");
      switch (verb) {
        case "--old-service": return Answer(OldRunnerService.Read(slots));
        case "--old-service-disable": return Answer(OldRunnerService.Disable(slots, In()));
        case "--old-service-restore": return Answer(OldRunnerService.Restore(slots, In()));
        case "--prepare-body": {
          string body = RunnerBody.Prepare(RunnerSlotCore.CarrierDirectory, RunnerSlotCore.CarrierMarker, slots, RunnerSlotCore.BodySddl(SlotAccountIdentity.AccountSid().Value));
          Dictionary<string, object> d = new Dictionary<string, object>(); d["ok"] = true; d["body"] = body; d["code"] = null;
          return Answer(RunnerSlotCore.Json(d));
        }
        case "--launch": {
          string spec = In();
          return RunnerSlotJob.Launch(spec, slots, new SlotAccountIdentity(), Console.Out);
        }
      }
      throw new SlotRefusal("RUNNER_SLOT_USAGE");
    } catch (SlotRefusal r) { return Answer(RunnerSlotCore.Refused(RunnerSlotCore.ReportContract, r.Code)); }
    catch { return Answer(RunnerSlotCore.Refused(RunnerSlotCore.ReportContract, "RUNNER_SLOT_UNCONFIRMED")); }
  }
}
