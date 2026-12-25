// Tests of RunnerSlotSupervisor.cs that need no LocalSystem, no slot account and no service (test/runner-slot.test.mjs compiles this
// file with RunnerSlotSupervisor.cs and CompanionJobHost.cs, /main:RunnerSlotPureTests):
//   (no arguments)       the pure checks and the file work in a temporary directory; prints {"status":"RUNNER_SLOT_PURE_PASS",...}
//   --job <slots root>   one job exactly as the verb --launch runs it, stdin the launch spec, as the caller (CurrentUserIdentity:
//                        no logon, a profile directory of its own instead of a new profile, ACLs inherited)
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Web.Script.Serialization;

// The caller runs the job; its "profile" is <slot>\.profile-<n>, deleted at the end like the slot account's profile.
public sealed class CurrentUserIdentity : ISlotIdentity {
  string profile;
  public void Begin(string slotDir, int sequence) {
    profile = slotDir + @"\.profile-" + sequence.ToString(System.Globalization.CultureInfo.InvariantCulture);
    if (!RunnerSlotNative.DeleteTree(profile)) throw new SlotRefusal("RUNNER_SLOT_PROFILE_LEFTOVER");
    RunnerSlotNative.NewDirectory(profile, null);
  }
  public IntPtr Token { get { return IntPtr.Zero; } }
  public string Desktop { get { return null; } }
  public string RootSddl { get { return null; } }
  public string WritableSddl { get { return null; } }
  public IDictionary Environment() {
    Hashtable env = new Hashtable(System.Environment.GetEnvironmentVariables(), StringComparer.OrdinalIgnoreCase);
    env["USERPROFILE"] = profile; env["APPDATA"] = profile + @"\AppData\Roaming"; env["LOCALAPPDATA"] = profile + @"\AppData\Local";
    return env;
  }
  public bool End() { return profile == null || RunnerSlotNative.DeleteTree(profile); }
}

public static class RunnerSlotPureTests {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CopyFileW(string from, string to, bool failIfExists);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool SetFileAttributesW(string path, uint attributes);
  static int count;
  static void Check(bool ok, string what) { count++; if (!ok) throw new Exception("FAILED: " + what); }
  static void Same(object want, object got, string what) { count++; if (!Equals(want, got)) throw new Exception("FAILED: " + what + ": want " + want + ", got " + got); }
  static string Refusal(Action a) { try { a(); return null; } catch (SlotRefusal r) { return r.Code; } }

  const string Slots = @"C:\whimwren-ci\slots";
  const string Slot = "whimwren-ci-test-win-01";
  static Dictionary<string, object> GoodSpec() {
    string job = Slots + "\\" + Slot + @"\4";
    Dictionary<string, object> env = new Dictionary<string, object>();
    env["TEMP"] = job + @"\_work\_tmp"; env["TMP"] = job + @"\_work\_tmp"; env["RUNNER_TOOL_CACHE"] = Slots + @"\cache\tool";
    env["npm_config_cache"] = job + @"\_work\_npm-cache"; env["ACTIONS_RUNNER_INPUT_JITCONFIG"] = "eyJhIjoxfQ==";
    env["ACTIONS_RUNNER_HOOK_JOB_STARTED"] = @"C:\whimwren-ci\hooks\started.ps1"; env["CLUED_RUNNER_HOOK_ENFORCE"] = "1";
    Dictionary<string, object> d = new Dictionary<string, object>();
    d["contract"] = RunnerSlotCore.LaunchContract; d["slot"] = Slot; d["sequence"] = 4; d["body"] = Slots + @"\runner-bin\" + new string('a', 64); d["environment"] = env;
    return d;
  }
  static string Spec(Action<Dictionary<string, object>> change) {
    Dictionary<string, object> d = GoodSpec(); change(d); return new JavaScriptSerializer().Serialize(d);
  }
  static Dictionary<string, object> Env(Dictionary<string, object> d) { return (Dictionary<string, object>)d["environment"]; }

  static void Launch() {
    RunnerSlotLaunch s = RunnerSlotCore.ParseLaunch(Spec(d => { }), Slots);
    Same(Slot, s.Slot, "slot"); Same(4, s.Sequence, "sequence"); Same(Slots + "\\" + Slot + @"\4", s.JobRoot, "job root");
    Same(7, s.Environment.Count, "environment");
    string[][] refused = {
      new[] { "not json", "RUNNER_SLOT_LAUNCH_NOT_JSON" }, new[] { "[1]", "RUNNER_SLOT_LAUNCH_NOT_JSON" },
      new[] { Spec(d => d["extra"] = 1), "RUNNER_SLOT_LAUNCH_KEYS" }, new[] { Spec(d => d.Remove("body")), "RUNNER_SLOT_LAUNCH_KEYS" },
      new[] { Spec(d => d["contract"] = "x/1"), "RUNNER_SLOT_LAUNCH_CONTRACT" },
      new[] { Spec(d => d["slot"] = @"..\..\x"), "RUNNER_SLOT_LAUNCH_SLOT" }, new[] { Spec(d => d["slot"] = "whimwren-ci-test-win-1"), "RUNNER_SLOT_LAUNCH_SLOT" },
      new[] { Spec(d => d["sequence"] = 0), "RUNNER_SLOT_LAUNCH_SEQUENCE" }, new[] { Spec(d => d["sequence"] = "4"), "RUNNER_SLOT_LAUNCH_SEQUENCE" },
      new[] { Spec(d => d["sequence"] = 1.5), "RUNNER_SLOT_LAUNCH_SEQUENCE" },
      new[] { Spec(d => d["body"] = @"C:\Windows"), "RUNNER_SLOT_LAUNCH_BODY" }, new[] { Spec(d => d["body"] = Slots + @"\runner-bin\..\..\x" + new string('a', 56)), "RUNNER_SLOT_LAUNCH_BODY" },
      new[] { Spec(d => d["body"] = @"D:\other\runner-bin\" + new string('a', 64)), "RUNNER_SLOT_LAUNCH_BODY" },
      new[] { Spec(d => d["environment"] = "x"), "RUNNER_SLOT_LAUNCH_ENVIRONMENT" },
      new[] { Spec(d => Env(d)["PATH"] = @"C:\evil"), "RUNNER_SLOT_LAUNCH_ENVIRONMENT" },
      new[] { Spec(d => Env(d)["ACTIONS_RUNNER_HOOK_x"] = "lower"), "RUNNER_SLOT_LAUNCH_ENVIRONMENT" },
      new[] { Spec(d => Env(d)["TEMP"] = @"C:\Windows\Temp"), "RUNNER_SLOT_LAUNCH_ENVIRONMENT" },
      new[] { Spec(d => Env(d)["TMP"] = Slots + "\\" + Slot + @"\3\_work\_tmp"), "RUNNER_SLOT_LAUNCH_ENVIRONMENT" },
      new[] { Spec(d => Env(d)["RUNNER_TOOL_CACHE"] = @"C:\tools"), "RUNNER_SLOT_LAUNCH_ENVIRONMENT" },
      new[] { Spec(d => Env(d)["npm_config_cache"] = @"C:\npm"), "RUNNER_SLOT_LAUNCH_ENVIRONMENT" },
      new[] { Spec(d => Env(d).Remove("ACTIONS_RUNNER_INPUT_JITCONFIG")), "RUNNER_SLOT_LAUNCH_ENVIRONMENT" },
      new[] { Spec(d => Env(d)["ACTIONS_RUNNER_INPUT_JITCONFIG"] = "a b"), "RUNNER_SLOT_LAUNCH_ENVIRONMENT" },
      new[] { Spec(d => Env(d)["ACTIONS_RUNNER_INPUT_JITCONFIG"] = ""), "RUNNER_SLOT_LAUNCH_ENVIRONMENT" },
      new[] { Spec(d => Env(d)["CLUED_RUNNER_HOOK_X"] = "a\0b"), "RUNNER_SLOT_LAUNCH_ENVIRONMENT" },
      new[] { Spec(d => Env(d)["CLUED_RUNNER_HOOK_X"] = 1), "RUNNER_SLOT_LAUNCH_ENVIRONMENT" },
    };
    foreach (string[] c in refused) { string json = c[0]; Same(c[1], Refusal(() => RunnerSlotCore.ParseLaunch(json, Slots)), "refusal " + c[1] + " " + json); }
    // the same spec is refused against another slots root
    Same("RUNNER_SLOT_LAUNCH_BODY", Refusal(() => RunnerSlotCore.ParseLaunch(Spec(d => { }), @"D:\slots")), "other slots root");
  }

  static void Environment() {
    Same("\"" + Slots + "\\" + Slot + "\\4\\bin\\Runner.Listener.exe\" run", RunnerSlotCore.CommandLine(Slots + "\\" + Slot + @"\4"), "command line");
    Hashtable account = new Hashtable();
    account["Path"] = @"C:\Windows"; account["USERPROFILE"] = @"C:\Users\whimwren-runner"; account["=C:"] = @"C:\"; account["RUNNER_ALLOW_RUNASROOT"] = "1";
    account["Actions_Runner_Input_Url"] = "x"; account["npm_config_prefix"] = @"C:\x"; account["NPM_CONFIG_CACHE"] = @"C:\y"; account["CLUED_RUNNER_HOOK_OLD"] = "o"; account["WHIMWREN_RUNNER_HOOK_OLD"] = "o";
    account["TEMP"] = @"C:\Users\whimwren-runner\AppData\Local\Temp";
    RunnerSlotLaunch s = RunnerSlotCore.ParseLaunch(Spec(d => { }), Slots);
    SortedDictionary<string, string> env = RunnerSlotCore.RunnerEnvironment(account, s.Environment);
    Same(string.Join(",", new[] { "ACTIONS_RUNNER_HOOK_JOB_STARTED", "ACTIONS_RUNNER_INPUT_JITCONFIG", "CLUED_RUNNER_HOOK_ENFORCE", "npm_config_cache", "Path", "RUNNER_TOOL_CACHE", "TEMP", "TMP", "USERPROFILE" }),
      string.Join(",", new List<string>(env.Keys).ToArray()), "runner environment keys");
    Same(s.Environment["TEMP"], env["TEMP"], "TEMP from the spec");
    Same(s.Environment["npm_config_cache"], env["npm_config_cache"], "npm cache from the spec");
    string block = RunnerSlotCore.EnvironmentBlock(env);
    Check(block.EndsWith("\0\0") && block.StartsWith("ACTIONS_RUNNER_HOOK_JOB_STARTED="), "block ends with two nulls, sorted");
    Same(11, block.Split('\0').Length, "block entries");
    SortedDictionary<string, string> big = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    big["A"] = new string('x', 32766);
    Same("RUNNER_SLOT_ENVIRONMENT_TOO_LONG", Refusal(() => RunnerSlotCore.EnvironmentBlock(big)), "block too long");
  }

  static KeyValuePair<string, string> Svc(string name, string account) { return new KeyValuePair<string, string>(name, account); }
  static void Services() {
    string slot, code;
    string p = RunnerSlotCore.ServicePrefix;
    List<KeyValuePair<string, string>> one = new List<KeyValuePair<string, string>> {
      Svc(p + "whimwren-ci-alpha-win-01", @".\whimwren-runner"), Svc(p + "whimwren-ci-alpha-win-02", @".\whimwren-control"), Svc("Spooler", "LocalSystem"),
      Svc(p + "carrier", @".\whimwren-runner") };
    Same(p + "whimwren-ci-alpha-win-01", RunnerSlotCore.OldServiceOf(one, out slot, out code), "one old service");
    Same("whimwren-ci-alpha-win-01", slot, "its slot"); Same(null, code, "no code");
    one.Add(Svc(p + "whimwren-ci-alpha-win-03", System.Environment.MachineName + @"\whimwren-runner"));
    Same(null, RunnerSlotCore.OldServiceOf(one, out slot, out code), "two old services");
    Same("RUNNER_SLOT_OLD_SERVICE_AMBIGUOUS", code, "ambiguous"); Same(null, slot, "no slot when ambiguous");
    List<KeyValuePair<string, string>> none = new List<KeyValuePair<string, string>> { Svc(p + "whimwren-ci-alpha-win-02", @".\whimwren-control"), Svc(p + "whimwren-ci-alpha-win-04", @"OTHER\whimwren-runner") };
    Same(null, RunnerSlotCore.OldServiceOf(none, out slot, out code), "the carrier is not the old service");
    Same("RUNNER_SLOT_NO_OLD_SERVICE", code, "none");
    Same(@"C:\whimwren-ci\runner-home-win-01", RunnerSlotCore.ServiceRootOf("\"C:\\whimwren-ci\\runner-home-win-01\\bin\\RunnerService.exe\""), "quoted image path");
    Same(@"C:\whimwren-ci\r", RunnerSlotCore.ServiceRootOf(@"C:\whimwren-ci\r\bin\RunnerService.exe --x"), "unquoted image path");
    Same(null, RunnerSlotCore.ServiceRootOf(@"C:\Windows\system32\svchost.exe -k x"), "not a runner");
    Same("running", RunnerSlotCore.StateName("Running"), "state"); Same("stop-pending", RunnerSlotCore.StateName("StopPending"), "state 2");
    Same("auto", RunnerSlotCore.StartTypeName(2), "auto"); Same("demand", RunnerSlotCore.StartTypeName(3), "demand"); Same("disabled", RunnerSlotCore.StartTypeName(4), "disabled");
    Same("unknown", RunnerSlotCore.StartTypeName(-1), "unknown");
  }

  static void Security() {
    string sid = "S-1-5-21-1000-2000-3000-1001";
    foreach (string sddl in new[] { RunnerSlotCore.RootSddl(sid), RunnerSlotCore.WritableSddl(sid), RunnerSlotCore.BodySddl(sid) }) {
      RawSecurityDescriptor d = new RawSecurityDescriptor(sddl);
      Check((d.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0, "protected " + sddl);
      bool sidReads = false, sidWrites = false;
      foreach (GenericAce a in d.DiscretionaryAcl) {
        CommonAce c = a as CommonAce;
        Check(c != null && c.AceQualifier == AceQualifier.AccessAllowed, "allow only");
        if (c.SecurityIdentifier.Value == sid && (c.AceFlags & AceFlags.InheritOnly) == 0) { sidReads |= (c.AccessMask & 0x1200a9) == 0x1200a9; sidWrites |= (c.AccessMask & 0x6) != 0; }
        Check(c.SecurityIdentifier.Value != "S-1-1-0" && c.SecurityIdentifier.Value != "S-1-5-11" && c.SecurityIdentifier.Value != "S-1-5-32-545", "no Everyone, Users or Authenticated Users");
      }
      Check(sidReads, "the account reads " + sddl);
      Check(sddl == RunnerSlotCore.BodySddl(sid) ? !sidWrites : sidWrites, "writes " + sddl);
    }
    // the job root: no delete, no write to what the runner did not create
    Check(RunnerSlotCore.RootSddl(sid).Contains("(A;;0x2;;;" + sid + ")") && RunnerSlotCore.RootSddl(sid).Contains("(A;OICIIO;0x1301bf;;;CO)"), "root: add file + creator owner");
    SecurityIdentifier s = new SecurityIdentifier(sid);
    FileSystemAccessRule root = RunnerSlotCore.DenyRule(s, "root"), tree = RunnerSlotCore.DenyRule(s, "tree");
    Same(0x6, (int)root.FileSystemRights, "deny root rights"); Same(InheritanceFlags.None, root.InheritanceFlags, "deny root this folder only");
    Same(0x156, (int)tree.FileSystemRights, "deny tree rights"); Same(InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, tree.InheritanceFlags, "deny tree inherits");
    Same(AccessControlType.Deny, tree.AccessControlType, "deny");
    Same(3, RunnerSlotCore.DenyTargets.Length, "three deny targets");
    string pw1 = RunnerSlotCore.NewPassword(), pw2 = RunnerSlotCore.NewPassword();
    Check(pw1 != pw2 && pw1.Length >= 32, "random passwords");
  }

  static byte[] Utf8(string s) { return new UTF8Encoding(false).GetBytes(s); }
  static void Entry() {
    byte[] entry = Utf8("export {};\n");
    string row = "{\"path\":\"src/runner-slot.mjs\",\"sha256\":\"" + RunnerSlotCore.Sha256(entry) + "\",\"bytes\":" + entry.Length + "}";
    byte[] manifest = Utf8("{\"contract\":\"whimwren.independent-ci.resident-installed-manifest/1\",\"root\":\"resident\",\"files\":[{\"path\":\"src/a.mjs\",\"sha256\":\"" + new string('0', 64) + "\",\"bytes\":1}," + row + "]}");
    string current = "{\"residentManifestSha256\":\"" + RunnerSlotCore.Sha256(manifest) + "\",\"other\":1}";
    string g;
    Same(null, RunnerSlotCore.CheckEntry(current, manifest, entry, out g), "entry fine"); Same(RunnerSlotCore.Sha256(manifest), g, "resident");
    Same("RUNNER_SLOT_ENTRY_CHANGED", RunnerSlotCore.CheckEntry(current, manifest, Utf8("export {}; \n"), out g), "entry changed");
    Same("RUNNER_SLOT_ENTRY_CHANGED", RunnerSlotCore.CheckEntry(current, manifest, null, out g), "entry missing");
    Same("RUNNER_SLOT_MANIFEST_NOT_THE_RESIDENT", RunnerSlotCore.CheckEntry("{\"residentManifestSha256\":\"" + new string('1', 64) + "\"}", manifest, entry, out g), "other resident");
    Same("RUNNER_SLOT_RESIDENT_UNREADABLE", RunnerSlotCore.CheckEntry("{}", manifest, entry, out g), "no resident");
    Same("RUNNER_SLOT_RESIDENT_UNREADABLE", RunnerSlotCore.CheckEntry("x", manifest, entry, out g), "current not json");
    byte[] without = Utf8("{\"files\":[]}");
    Same("RUNNER_SLOT_ENTRY_NOT_IN_MANIFEST", RunnerSlotCore.CheckEntry("{\"residentManifestSha256\":\"" + RunnerSlotCore.Sha256(without) + "\"}", without, entry, out g), "not in manifest");
    Same(null, g, "no resident when refused");
  }

  static void Small() {
    int[] want = { 0, 5, 10, 20, 40, 60, 60 }; int[] at = { 0, 1, 2, 3, 4, 5, 9 };
    for (int i = 0; i < at.Length; i++) Same(want[i], RunnerSlotCore.BackoffSeconds(at[i]), "backoff " + at[i]);
    Same(@"C:\whimwren-ci\slots", RunnerSlotCore.Normalize(@"C:\whimwren-ci\slots\"), "normalize");
    Same("RUNNER_SLOT_ROOT_REFUSED", Refusal(() => RunnerSlotCore.Normalize(@"relative\x")), "relative root");
    Same("RUNNER_SLOT_ROOT_REFUSED", Refusal(() => RunnerSlotCore.Normalize(@"\\server\share\x")), "UNC root");
  }

  // --operator-wsl (PLAN-cbe653ca-s4-blockers item 3): wsl.exe only, a distribution of this node's Linux slots only, as the Owner's
  // logged-on session only; each refusal its own code. The new P/Invokes bind (Marshal.Prelink) without running anything.
  static void Operator() {
    string wsl = RunnerSlotCore.WslExe;
    List<string> distros = new List<string> { "WhimwrenCI-Linux" };
    string[] good = { "--operator-wsl", wsl, "--distribution", "WhimwrenCI-Linux", "--user", "root", "--exec", "/usr/bin/python3.12", "-I", "-c", "import sys;print(1)", new string('a', 64), "--slots" };
    Same("\"" + wsl + "\" --distribution WhimwrenCI-Linux --user root --exec /usr/bin/python3.12 -I -c \"import sys;print(1)\" " + new string('a', 64) + " --slots",
      RunnerSlotCore.OperatorCommandLine(good, distros), "operator command line");
    string[] other = (string[])good.Clone(); other[1] = @"C:\Windows\System32\cmd.exe";
    Same("RUNNER_SLOT_OPERATOR_PROGRAM", Refusal(() => RunnerSlotCore.OperatorCommandLine(other, distros)), "not wsl.exe");
    string[] outside = (string[])good.Clone(); outside[3] = "WhimwrenDev-Linux";
    Same("RUNNER_SLOT_OPERATOR_DISTRIBUTION", Refusal(() => RunnerSlotCore.OperatorCommandLine(outside, distros)), "distribution outside the profile");
    Same("RUNNER_SLOT_OPERATOR_DISTRIBUTION", Refusal(() => RunnerSlotCore.OperatorCommandLine(good, new List<string>())), "no profile: nothing allowed");
    string[] user = (string[])good.Clone(); user[4] = "--cd";
    Same("RUNNER_SLOT_OPERATOR_ARGS", Refusal(() => RunnerSlotCore.OperatorCommandLine(user, distros)), "other wsl arguments");
    Same("RUNNER_SLOT_OPERATOR_ARGS", Refusal(() => RunnerSlotCore.OperatorCommandLine(new[] { "--operator-wsl", wsl, "--distribution", "WhimwrenCI-Linux" }, distros)), "short");

    string sid = "S-1-5-21-1-2-3-1001";
    Same(3, RunnerSlotCore.OperatorSession(new[] { 1, 2, 3 }, new[] { "S-1-5-21-1-2-3-1002", sid, sid }, new[] { true, false, true }, sid), "the active session of the Owner");
    Same(2, RunnerSlotCore.OperatorSession(new[] { 1, 2 }, new[] { "S-1-5-21-1-2-3-1002", sid }, new[] { true, false }, sid), "a disconnected one when none is active");
    Same("RUNNER_SLOT_OPERATOR_NOT_LOGGED_ON", Refusal(() => RunnerSlotCore.OperatorSession(new[] { 1 }, new[] { "S-1-5-21-1-2-3-1002" }, new[] { true }, sid)), "Owner not logged on");
    Same("RUNNER_SLOT_OPERATOR_NOT_LOGGED_ON", Refusal(() => RunnerSlotCore.OperatorSession(new int[0], new string[0], new bool[0], sid)), "nobody logged on");

    Same(sid, RunnerSlotCore.OperatorSid("{\"contract\":\"whimwren.independent-ci.companion-account/1\",\"companionSid\":\"S-1-5-21-1-2-3-1003\",\"operatorSid\":\"" + sid + "\"}"), "operator sid");
    Same("RUNNER_SLOT_OPERATOR_UNKNOWN", Refusal(() => RunnerSlotCore.OperatorSid("{\"contract\":\"x\",\"operatorSid\":\"" + sid + "\"}")), "other contract");
    Same("RUNNER_SLOT_OPERATOR_UNKNOWN", Refusal(() => RunnerSlotCore.OperatorSid("{\"contract\":\"whimwren.independent-ci.companion-account/1\",\"operatorSid\":\"S-1-5-18\"}")), "not a user sid");

    string profiles = "{\"hosts\":[{\"hostname\":\"DESK-W-591\",\"linux_runner\":{\"name\":\"whimwren-ci-company-linux-01\",\"distro\":\"WhimwrenCI-Linux\"},"
      + "\"additional_linux_runners\":[{\"name\":\"whimwren-ci-company-linux-02\",\"distro\":\"WhimwrenCI-Linux\"},{\"name\":\"whimwren-ci-company-linux-03\",\"distro\":\"Other-Linux\"}]},"
      + "{\"hostname\":\"Turing\",\"linux_runner\":{\"name\":\"whimwren-ci-turing-linux-01\",\"distro\":\"Ubuntu-24.04\"}}]}";
    Same("WhimwrenCI-Linux,Other-Linux", string.Join(",", RunnerSlotCore.OperatorDistributions(profiles, "desk-w-591").ToArray()), "this host's slot distributions");
    Same("", string.Join(",", RunnerSlotCore.OperatorDistributions(profiles, "elsewhere").ToArray()), "unknown host");
    Same("", string.Join(",", RunnerSlotCore.OperatorDistributions("not json", "DESK-W-591").ToArray()), "unreadable profiles");

    int bound = 0;
    foreach (System.Reflection.MethodInfo m in typeof(RunnerSlotOperator).GetMethods(System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Public))
      if (m.IsDefined(typeof(DllImportAttribute), false)) { Marshal.Prelink(m); bound++; }
    Check(bound >= 6, "the operator's P/Invokes bind (" + bound + ")");
  }

  // The file work: a body deeper than MAX_PATH with a read-only file, hard-linked into a job root and deleted again (the body keeps
  // its files); a junction is deleted, never followed; leftover job roots; the carrier body.
  static void Files() {
    string tmp = Path.Combine(Path.GetTempPath(), "whimwren-rs-pure-" + Guid.NewGuid().ToString("N"));
    RunnerSlotNative.NewDirectory(tmp, null);
    try {
      string body = tmp + @"\body", deep = body + @"\externals";
      RunnerSlotNative.NewDirectory(body, null); RunnerSlotNative.NewDirectory(body + @"\bin", null); RunnerSlotNative.NewDirectory(deep, null);
      for (int i = 0; i < 6; i++) { deep += "\\" + new string((char)('a' + i), 50); RunnerSlotNative.NewDirectory(deep, null); }
      File.WriteAllText(body + @"\bin\Runner.Listener.exe", "listener");
      File.WriteAllText(body + @"\bin\readonly.txt", "keep");
      Check(SetFileAttributesW(body + @"\bin\readonly.txt", 1), "read-only attribute");
      string deepFile = deep + @"\deep.txt";
      Check(deepFile.Length > 300, "deeper than MAX_PATH");
      Check(CopyFileW(body + @"\bin\Runner.Listener.exe", RunnerSlotNative.Long(deepFile), true), "deep file");
      string job = tmp + @"\slots\" + Slot + @"\1";
      RunnerSlotNative.EnsureDirectory(tmp + @"\slots"); RunnerSlotNative.EnsureDirectory(tmp + @"\slots\" + Slot);
      RunnerSlotNative.NewDirectory(job, null);
      Same("RUNNER_SLOT_DIRECTORY_NOT_CREATED", Refusal(() => RunnerSlotNative.NewDirectory(job, null)), "a job root that exists is refused");
      RunnerSlotNative.LinkTree(body, job);
      string linked = job + deepFile.Substring(body.Length);
      Check(RunnerSlotNative.Exists(linked) && RunnerSlotNative.Exists(job + @"\bin\readonly.txt"), "linked");
      // a junction the job made, to a directory outside
      string outside = tmp + @"\outside";
      RunnerSlotNative.NewDirectory(outside, null); File.WriteAllText(outside + @"\keep.txt", "keep");
      Check(Junction(job + @"\_work-link", outside), "junction");
      RunnerSlotNative.NewDirectory(tmp + @"\slots\" + Slot + @"\2", null);
      RunnerSlotNative.NewDirectory(tmp + @"\slots\" + Slot + @"\cache", null);
      Check(RunnerSlotNative.RemoveLeftoverRoots(tmp + @"\slots\" + Slot), "leftover roots removed");
      Check(!RunnerSlotNative.Exists(job) && !RunnerSlotNative.Exists(tmp + @"\slots\" + Slot + @"\2"), "job roots gone");
      Check(RunnerSlotNative.Exists(tmp + @"\slots\" + Slot + @"\cache"), "not a job root: kept");
      Check(File.Exists(outside + @"\keep.txt"), "the junction was not followed");
      Check(RunnerSlotNative.Exists(deepFile) && File.ReadAllText(body + @"\bin\readonly.txt") == "keep", "the body keeps its files");
      Check((File.GetAttributes(body + @"\bin\readonly.txt") & FileAttributes.ReadOnly) != 0, "still read-only");
      // a body that holds a reparse point is not linked
      Check(Junction(body + @"\link", outside), "junction in the body");
      RunnerSlotNative.NewDirectory(job, null);
      Same("RUNNER_SLOT_BODY_REPARSE_POINT", Refusal(() => RunnerSlotNative.LinkTree(body, job)), "reparse point in the body");
      Check(RunnerSlotNative.DeleteTree(job) && RunnerSlotNative.DeleteTree(body + @"\link"), "cleaned");

      // the carrier body
      string carrier = tmp + @"\carrier", marker = tmp + @"\carrier.first-install-complete", slots = tmp + @"\slots";
      Same("RUNNER_SLOT_CARRIER_MISSING", Refusal(() => RunnerBody.Prepare(carrier, marker, slots, null)), "no carrier");
      RunnerSlotNative.NewDirectory(carrier, null); RunnerSlotNative.NewDirectory(carrier + @"\bin", null); RunnerSlotNative.NewDirectory(carrier + @"\externals", null);
      RunnerSlotNative.NewDirectory(carrier + @"\externals\node", null); RunnerSlotNative.NewDirectory(carrier + @"\_work", null);
      File.WriteAllText(carrier + @"\bin\Runner.Listener.exe", "listener"); File.WriteAllText(carrier + @"\externals\node\node.exe", "node");
      File.WriteAllText(carrier + @"\.runner", "the carrier's own registration"); File.WriteAllText(carrier + @"\_work\x", "work");
      File.WriteAllText(marker, "not a sha");
      Same("RUNNER_SLOT_CARRIER_MISSING", Refusal(() => RunnerBody.Prepare(carrier, marker, slots, null)), "marker without a sha");
      string sha = new string('e', 64);
      File.WriteAllText(marker, sha + "\r\n");
      RunnerSlotNative.NewDirectory(slots + @"\runner-bin", null);
      RunnerSlotNative.NewDirectory(slots + @"\runner-bin\" + new string('f', 64), null);
      RunnerSlotNative.NewDirectory(slots + @"\runner-bin\.partial-old", null);
      string prepared = RunnerBody.Prepare(carrier, marker, slots, null);
      Same(slots + @"\runner-bin\" + sha, prepared, "body path");
      Check(File.ReadAllText(prepared + @"\externals\node\node.exe") == "node" && File.Exists(prepared + @"\bin\Runner.Listener.exe"), "body copied");
      Check(!File.Exists(prepared + @"\.runner") && !Directory.Exists(prepared + @"\_work"), "only bin and externals");
      Same(1, Directory.GetFileSystemEntries(slots + @"\runner-bin").Length, "other bodies removed");
      File.WriteAllText(carrier + @"\bin\Runner.Listener.exe", "changed without a new marker");
      Same(prepared, RunnerBody.Prepare(carrier, marker, slots, null), "prepared once per archive");
      Same("listener", File.ReadAllText(prepared + @"\bin\Runner.Listener.exe"), "not copied again");
    } finally {
      Check(RunnerSlotNative.DeleteTree(tmp), "temporary directory deleted");
    }
  }
  static bool Junction(string link, string target) {
    ProcessStartInfo p = new ProcessStartInfo(System.Environment.GetEnvironmentVariable("ComSpec") ?? @"C:\Windows\System32\cmd.exe", "/d /c mklink /J \"" + link + "\" \"" + target + "\"");
    p.UseShellExecute = false; p.CreateNoWindow = true; p.RedirectStandardOutput = true;
    using (Process x = Process.Start(p)) { x.StandardOutput.ReadToEnd(); x.WaitForExit(); return x.ExitCode == 0; }
  }

  // B7-4b gamma-a (PLAN-489152fa-B7-4b section 3.1): one name rule per brand. The machine names are written once, as the
  // Whimwren name; NodeName derives the old name for brand "clued" and leaves it for "whimwren"; the running program's brand
  // is read from where it sits (this scratch directory: "clued").
  static void Brands() {
    var brandRule = typeof(WhimwrenRunnerSlots).GetMethod("NodeName", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
    Check(brandRule != null, "brand-name-rule-present");
    if (brandRule == null) return;
    Func<string, string, string> N = (nm, b) => (string)brandRule.Invoke(null, new object[] { nm, b });
    foreach (string nm in new[] { "WhimwrenRunnerSlots", "WhimwrenRunnerSlots.exe", "WhimwrenIndependentCI", "Whimwren", @"C:\ProgramData\WhimwrenIndependentCI\resident" }) {
      Check(N(nm, "whimwren") == nm, "brand-whimwren-keeps:" + nm);
      Check(N(nm, "clued") == nm.Replace("Whimwren", "Clued"), "brand-whimwren-derives:" + nm);
    }
    string running = N("WhimwrenRunnerSlots", null);
    Check(running == "WhimwrenRunnerSlots" || running == "CluedRunnerSlots", "running-brand-is-one-of-the-two:" + running);
  }

  public static int Main(string[] args) {
    if (args.Length == 2 && args[0] == "--job") {
      string slots = RunnerSlotCore.Normalize(args[1]);
      return RunnerSlotJob.Launch(Console.In.ReadToEnd(), slots, new CurrentUserIdentity(), Console.Out);
    }
    try {
      Launch(); Environment(); Services(); Security(); Entry(); Small(); Operator(); Files(); Brands();
    } catch (Exception e) {
      Console.Out.WriteLine("{\"status\":\"RUNNER_SLOT_PURE_FAIL\",\"assertions\":" + count + ",\"error\":" + new JavaScriptSerializer().Serialize(e.ToString()) + "}");
      return 1;
    }
    Console.Out.WriteLine("{\"status\":\"RUNNER_SLOT_PURE_PASS\",\"assertions\":" + count + "}");
    return 0;
  }
}
