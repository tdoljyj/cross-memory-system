"""Tests for scripts/hooks/whimwren_work_claim_guard.py (Claude Code work-claim hooks)."""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HOOK = ROOT / "scripts" / "hooks" / "whimwren_work_claim_guard.py"
CLAIM_ID = "1bd72d4d-d2f8-4459-b3a7-c0521258e405"
TASK_ID = "178ff66c-1432-46e2-8b27-d8a7a1755be5"


def setUpModule() -> None:
    # No test may read or write this computer's real ~/.whimwren (project hook settings and records).
    home = tempfile.TemporaryDirectory()
    unittest.addModuleCleanup(home.cleanup)
    saved = {name: os.environ.get(name) for name in ("HOME", "USERPROFILE")}

    def restore() -> None:
        for name, value in saved.items():
            os.environ.pop(name, None) if value is None else os.environ.__setitem__(name, value)

    unittest.addModuleCleanup(restore)
    os.environ.update(HOME=home.name, USERPROFILE=home.name)


def load_guard():
    spec = importlib.util.spec_from_file_location("whimwren_work_claim_guard", HOOK)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


GUARD = load_guard()


def bash_kind(command: str) -> str | None:
    return GUARD.guarded_kind({"tool_name": "Bash", "tool_input": {"command": command}})


def powershell_kind(command: str) -> str | None:
    return GUARD.guarded_kind({"tool_name": "PowerShell", "tool_input": {"command": command}})


def stamp(delta: timedelta) -> str:
    # Postgres prints a variable-length fraction; keep five digits on purpose.
    value = datetime.now(timezone.utc) + delta
    return value.strftime("%Y-%m-%dT%H:%M:%S.") + f"{value.microsecond:06d}"[:5] + "+00:00"


def claim(status: str = "ACTIVE", claim_id: str = CLAIM_ID, expires: timedelta = timedelta(hours=2)) -> dict:
    return {"claim_id": claim_id, "task_id": TASK_ID, "context_key": "global", "fence": 1,
            "lease_version": 1, "status": status, "expires_at": stamp(expires),
            "write_set": ["scripts/hooks/whimwren_work_claim_guard.py"], "base_commit": "1b6ca6d8",
            "holder_session_ref": "session_test"}


def committed(value: dict) -> dict:
    return {"status": "committed", "receipt_id": "r1", "claim": value}


class WorkClaimGuardTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.project = Path(self.tmp.name) / "project"
        self.project.mkdir()
        self.env = {**os.environ, "TMPDIR": self.tmp.name, "CLAUDE_PROJECT_DIR": str(self.project)}
        for name in ("WHIMWREN_WORK_CLAIM_GUARD", "WHIMWREN_WORK_CLAIM", "WHIMWREN_CONTEXT_READ_TOKEN",
                     "WHIMWREN_SUPABASE_URL", "WHIMWREN_SUPABASE_PUBLISHABLE_KEY"):
            self.env.pop(name, None)

    def run_hook(self, payload: dict, env: dict | None = None) -> subprocess.CompletedProcess:
        payload = {"session_id": "s1", **payload}
        return subprocess.run([sys.executable, str(HOOK)], input=json.dumps(payload), text=True,
                              capture_output=True, env=env or self.env, timeout=30)

    def pre(self, name: str, tool_input: dict, session: str = "s1", env: dict | None = None):
        return self.run_hook({"hook_event_name": "PreToolUse", "session_id": session,
                              "tool_name": name, "tool_input": tool_input}, env)

    def bash(self, command: str, session: str = "s1", env: dict | None = None):
        return self.pre("Bash", {"command": command}, session, env)

    def powershell(self, command: str, session: str = "s1", env: dict | None = None):
        return self.pre("PowerShell", {"command": command}, session, env)

    def post(self, name: str, response, tool_input: dict | None = None):
        return self.run_hook({"hook_event_name": "PostToolUse", "tool_name": name,
                              "tool_input": tool_input or {}, "tool_response": response})

    def stored(self) -> dict:
        path = self.project / ".whimwren" / "work-claim.json"
        return json.loads(path.read_text(encoding="utf-8"))["claims"] if path.exists() else {}

    # PreToolUse -------------------------------------------------------------

    def test_push_without_claim_blocks_once_per_session(self):
        first = self.bash("git push -u origin claude/x")
        self.assertEqual(first.returncode, 2)
        self.assertIn("Native binds the PR to its Task", first.stderr)
        self.assertIn("whimwren_work_claim", first.stderr)
        self.assertEqual(self.bash("git push -u origin claude/x").returncode, 0)
        self.assertEqual(self.bash("git push -u origin claude/x", session="s2").returncode, 2)

    def test_spend_and_publish_are_reported_separately(self):
        self.assertEqual(self.bash("cd apps/whimwren-cloud && npm run build").returncode, 2)
        self.assertEqual(self.bash("node --test tests/a.test.mjs").returncode, 0)
        self.assertEqual(self.bash("gh pr create --fill").returncode, 2)

    def test_guarded_commands(self):
        for command in ("npm ci", "npm install", "pnpm test", "yarn add x", "npm run test:work:claims",
                        "node --test x.mjs", "python3 -m pytest -q", "pytest", "python3 -m unittest t",
                        "pip install -r r.txt", "npx vitest run", "cargo test", "go build ./...",
                        "FOO=1 npm test", "cd a; npm ci", "true && git push", "npm run mcp:tools:verify",
                        "npx tsc --noEmit", "npx --yes wrangler deploy", "gh workflow run g4.yml -f ref=x",
                        "gh run rerun 123 --failed"):
            with self.subTest(command=command):
                self.assertEqual(self.bash(command, session=command).returncode, 2)

    def test_unguarded_commands_pass(self):
        for command in ("git status", "ls -la", "git commit -m 'git push later'", "echo npm test",
                        "grep -rn 'node --test' .", "git fetch origin main", "npm view next version",
                        "npm info x", "gh run view 1", "gh workflow list", "echo npx tsc",
                        "cat <<'EOF' > f\ngit push\nnpm ci\nEOF"):
            with self.subTest(command=command):
                self.assertEqual(self.bash(command, session=command).returncode, 0)

    # Task ada1334c: inside the quoted arguments of a read-only text command, a
    # | ; ( or command word is data, not a command.
    QUOTED_DATA = ("rg 'foo|npx tsc' .", "grep -E '(npm test|node --test)' package.json",
                   "grep -rn 'x; npm ci' .", 'git commit -m "fix: (npm test) | npx tsc"',
                   "git log --grep 'npm ci'", 'git commit -m "subject\nnpm ci in the body"',
                   "LC_ALL=C grep -n 'a|npm ci' f", "sudo rg 'x; git push' /", "git tag -a v1 -m 'v1; npm ci'",
                   "sed -n '/a|npm test/p' f", "awk '/x|npm ci/' f", "echo 'a; npm test'",
                   "printf '%s; npm ci\\n' x", "git show HEAD --grep='x|npm ci'", "git grep -n 'x|npm ci'",
                   "rg 'a|npx tsc' . | head -5", "grep -c 'x;npm ci' f > out.txt", "egrep '(npm test)' f; ls",
                   'echo "$(date) | npm test"', 'grep "a|npm ci" f && git status', "rg $'a\\'|npm ci' .")
    # Everything else is scanned exactly as origin/main 1dcf6ef scanned it. The
    # expected kinds are what that version's guarded_kind returns for each one.
    SCANNED_AS_WRITTEN = (
        ("ssh host 'cd app && npm ci'", "spend"),
        ("echo 'cd x && npm test' | bash", "spend"),
        ("$SHELL -c 'cd x && npm test'", "spend"),
        ("docker run img ash -c 'cd x && npm test'", "spend"),
        ("su -c 'cd x && npm test'", "spend"),
        ("bash <<< 'cd x && npm test'", "spend"),
        ("sh " + "-o " * 36 + "-c 'a; npm test'", "spend"),
        ("cd apps/x && npm test", "spend"),
        ("(npm test)", "spend"),
        ("foo | npx tsc", "spend"),
        ("echo 'a|b' | npx tsc", "spend"),
        ('echo "$(npm test)"', "spend"),
        ("grep x f && npm test", "spend"),
        ("rg foo | npx tsc", "spend"),
        ('sh -c "npm test"', None),
        ("bash -c 'cd x && npm test'", "spend"),
        ("eval 'x; npm test'", "spend"),
        ("xargs sh -c 'x; npm test'", "spend"),
        ("node -e 'x; npm test'", "spend"),
        ("python3 -c 'x; npm test'", "spend"),
        ("echo 'cd x && npm test' | grep cd | sh", "spend"),
        ("echo 'x && npm test' 2>&1 | bash", "spend"),
        ("(echo 'x; npm test') | sh", "spend"),
        ("{ echo 'x; npm test'; } | sh", "spend"),
        ("bash <(echo 'cd x; npm test')", "spend"),
        ('echo "`cd x && npm test`"', "spend"),
        ("echo \"$(grep 'a|npm ci' f)\"", "spend"),
        ("grep x <(npm test)", "spend"),
        ("awk 'BEGIN{system(\"x; npm test\")}'", "spend"),
        ("sed -n '1e x; npm test' f", "spend"),
        ("sed -n 's/a/x; npm test/ge' f", "spend"),
        ("rg --pre 'x; npm test' foo", "spend"),
        ("git grep -O'x; npm test' foo", "spend"),
        ("printf -v c 'x; npm test'", "spend"),
        ("/usr/bin/grep 'x; npm ci' f", "spend"),
        ("git -C d log --grep 'x; npm ci'", "spend"),
        ("PAGER='x; npm test' git log", "spend"),
        ("grep 'unterminated | npm ci", "spend"),
        ("ls # it's here\nnpm ci", "spend"),
        ("for f in *; do grep 'a|b' $f; done; npm ci", "spend"),
        ("git push", "publish"),
        ("rg -n 'x|y' . && git push", "publish"),
        ("echo 'a; git push' | sh", "publish"),
        ("grep x f; gh pr create --fill", "publish"),
        ("git commit -m x && git push origin HEAD", "publish"),
        ("ssh h 'git push'", None),
        ("sh -c 'git push'", None),
    )

    def test_quoted_data_in_text_commands_passes(self):
        for n, command in enumerate(self.QUOTED_DATA):
            with self.subTest(command=command):
                self.assertIsNone(bash_kind(command))
                result = self.bash(command, session=f"quoted-data-{n}")
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_other_commands_are_scanned_as_written(self):
        for command, expected in self.SCANNED_AS_WRITTEN:
            with self.subTest(command=command):
                self.assertEqual(bash_kind(command), expected)
        self.assertEqual(self.bash("echo 'cd x && npm test' | bash", session="piped").returncode, 2)
        self.assertEqual(self.bash("ssh host 'git push'; git push", session="pushed").returncode, 2)

    # Task ee78df7f: the PowerShell tool is checked exactly as Bash is. The command is read as
    # PowerShell, whose call operator, .exe names, quoting and script blocks differ from a POSIX shell.
    POWERSHELL_KINDS = (
        ("git push", "publish"),
        ("git push -u origin work", "publish"),
        ("& git push", "publish"),
        ("& git push origin work", "publish"),
        ("&git push", "publish"),
        ("& 'git' push", "publish"),
        ('& "git" push', "publish"),
        (r'& "C:\Program Files\Git\cmd\git.exe" push', "publish"),
        (r"& 'C:\Program Files\Git\cmd\git.exe' -C 'C:\w\x' push origin HEAD", "publish"),
        ("GIT.EXE push", "publish"),
        ("git.exe push", "publish"),
        (r"git -C C:\w\x push", "publish"),
        (r"cd C:\w\x; git push", "publish"),
        ("cd C:\\w\\x\r\ngit push", "publish"),
        ("git status && git push", "publish"),
        ("git add .; git commit -m 'x'; git push", "publish"),
        ("if ($?) { git push }", "publish"),
        ("try { git push } catch { throw }", "publish"),
        ("foreach ($b in @('a','b')) { git push origin $b }", "publish"),
        ("git push `\n  origin work", "publish"),
        ("git push 2>&1 | Out-Host", "publish"),
        ("$env:X = '1'; git push", "publish"),
        ('Write-Output "$(git push)"', "publish"),
        ("gh pr create --fill", "publish"),
        ("& gh.exe pr create --title 'x' --body 'y'", "publish"),
        ("gh pr edit 5 --body 'y'", "publish"),
        ("npm.cmd test", "spend"),
        ("& npm run build", "spend"),
        ("& npx.cmd tsc --noEmit", "spend"),
        ("pytest.exe -q", "spend"),
        ("cd apps\\whimwren-cloud; npm ci", "spend"),
        ("gh workflow run g4.yml", "spend"),
        ("git status", None),
        ("git fetch origin main", None),
        ("Get-ChildItem", None),
        ("& git status", None),
        ("Write-Host 'git push later'", None),
        ('Write-Host "run; git push"', None),
        ("Write-Output 'npm test'", None),
        ('Write-Host "quote`"; git push"', None),  # the backtick escapes the quote: one string
        ('Write-Host "doubled"";git push"', None),
        ("Write-Host 'it''s; git push'", None),
        ("echo 'a; git push'", None),
        ("git commit -m 'x; git push'", None),
        ('git commit -m "x`; git push"', None),
        ("Get-ChildItem | Select-String 'git push'", None),
        ("$x = 'git push'", None),
        ("git log --oneline # git push", None),
        ("<# git push #> git status", None),
        ("Write-Host @'\ngit push\nnpm ci\n'@", None),
        ("git commit -m @'\nnote: git push\n'@", None),
        ("'unterminated; git push", "publish"),  # unparsed, so scanned as written, as Bash is
        # PR #990 review: the command often sits behind an assignment, a cast or an Out-Null.
        ("$out = git push 2>&1", "publish"),
        ("$url = gh pr create --fill", "publish"),
        ("$null = git push", "publish"),
        ("$x=git push", "publish"),
        ("$a += git push", "publish"),
        ("${x} = git push", "publish"),
        ("$script:x = git push", "publish"),
        ("$env:O = git push", "publish"),
        ("[string]$o = git push origin work", "publish"),
        ("[string[]]$o = git.exe push 2>&1 | Out-String", "publish"),
        ("$a = $b = git push", "publish"),
        ("cd x; $o = git push", "publish"),
        ("$o = & git push", "publish"),
        ("$o = & 'C:\\Program Files\\Git\\cmd\\git.exe' push", "publish"),
        ("$o = $(git push)", "publish"),
        ("$o = (git push 2>&1)", "publish"),
        ("[void](git push)", "publish"),
        ("[void](gh pr create --fill)", "publish"),
        ("git push | Out-Null", "publish"),
        ("(git push) | Out-Null", "publish"),
        ("git push *> $null", "publish"),
        ("$o = npm.cmd test 2>&1", "spend"),
        ("[void](npm ci)", "spend"),
        (r"git --work-tree=C:\x push", "publish"),
        (r"git --git-dir=C:\x\.git push", "publish"),
        (r"git -C C:\x --no-pager push", "publish"),
        (r'& "$env:ProgramFiles\Git\cmd\git.exe" push', "publish"),
        (r"& $env:ProgramFiles\Git\cmd\git.exe push", "publish"),
        (r"C:\Git\cmd\git.exe push", "publish"),
        (r".\git.exe push", "publish"),
        ("Start-Process git -ArgumentList 'push','origin','work' -Wait -NoNewWindow", "publish"),
        ("Start-Process -FilePath git -ArgumentList 'push -u origin work'", "publish"),
        ("Start-Process -FilePath git.exe -ArgumentList push -NoNewWindow", "publish"),
        ("start git -ArgumentList push", "publish"),
        ("saps gh -Args 'pr create --fill'", "publish"),
        ("Start-Process gh -ArgumentList @('pr','create','--fill')", "publish"),
        ("Start-Process git -Arg push -WorkingDirectory C:\\x", "publish"),
        ("$x = 'git push'", None),
        ("$x = \"git push\"", None),
        ("$x = Get-Date", None),
        ("$x = git status", None),
        ("$p = 'a'; git status", None),
        ("$env:PATH = \"C:\\x;\" + $env:PATH", None),
        ("$o = git log --oneline -n 3", None),
        ("'git push' | Out-File a.txt", None),
        ('"git push" | clip', None),
        ("'git push'", None),
        ("switch ($x) { 'git push' { 1 } }", None),
        ("Start-Process notepad", None),
        ("Start-Process git -ArgumentList 'status'", None),
        ("Start-Process git -ArgumentList $args", None),
        ("Start-Process -FilePath 'C:\\Program Files\\App\\app.exe' -ArgumentList 'push'", None),
    )

    def test_powershell_commands_are_guarded_like_bash(self):
        for command, expected in self.POWERSHELL_KINDS:
            with self.subTest(command=command):
                self.assertEqual(powershell_kind(command), expected)
        # Like the Bash tool, a nested shell's string is not read: ssh h 'git push' and sh -c 'git push' pass.
        for command in ("pwsh -c \"git push\"", "Invoke-Expression 'git push'", "cmd /c git push"):
            with self.subTest(command=command):
                self.assertIsNone(powershell_kind(command))

    def test_powershell_push_without_claim_blocks_once_per_session(self):
        for n, command in enumerate(("git push -u origin claude/x", "& git push -u origin claude/x",
                                     r"& 'C:\Program Files\Git\cmd\git.exe' push", "gh pr create --fill")):
            with self.subTest(command=command):
                first = self.powershell(command, session=f"ps-{n}")
                self.assertEqual(first.returncode, 2)
                self.assertIn("Native binds the PR to its Task", first.stderr)
                self.assertIn("whimwren_work_claim", first.stderr)
                self.assertEqual(self.powershell(command, session=f"ps-{n}").returncode, 0)
        self.assertEqual(self.powershell("npm.cmd run build", session="ps-spend").returncode, 2)
        self.assertEqual(self.powershell("Write-Host 'git push'", session="ps-data").returncode, 0)
        # The one report per session and kind is shared with the Bash tool: the guard is one guard.
        self.assertEqual(self.bash("git push", session="ps-0").returncode, 0)

    def test_powershell_claim_allows_and_env_off_switch_skip(self):
        self.post("mcp__Whimwren__whimwren_work_claim", committed(claim()))
        for command in ("git push", "& git push", "npm.cmd test"):
            with self.subTest(command=command):
                self.assertEqual(self.powershell(command, session=command).returncode, 0)

    def test_settings_run_the_guard_before_the_powershell_tool_too(self):
        settings = json.loads((ROOT / ".claude" / "settings.json").read_text(encoding="utf-8"))
        groups = [group for group in settings["hooks"]["PreToolUse"]
                  if any(hook["command"].endswith('whimwren_work_claim_guard.py"') for hook in group["hooks"])]
        self.assertEqual(len(groups), 1)
        matcher = re.compile(groups[0]["matcher"])
        for tool in sorted(GUARD.SHELL_TOOLS | GUARD.EDIT_TOOLS | {"Agent", "Workflow"}):
            with self.subTest(tool=tool):
                self.assertIsNotNone(matcher.fullmatch(tool))
        self.assertIsNotNone(matcher.fullmatch("mcp__github__push_files"))
        for tool in ("Read", "Grep", "PowerShellX"):
            with self.subTest(tool=tool):
                self.assertIsNone(matcher.fullmatch(tool))

    def test_powershell_text_is_rewritten_for_the_posix_readers(self):
        for command, expected in (
                ("git push", "git push"),
                ("& git push", "& git push"),
                ("& 'git' push", "& git push"),
                (r'& "C:\Program Files\Git\cmd\git.exe" push', "& git push"),
                ("GIT.EXE push", "git push"),
                (r"git -C C:\w\x push", r"git -C 'C:\w\x' push"),
                (r"cd $env:TEMP\x; git push", r"cd $env:TEMP\\x; git push"),
                ("if ($?) { git push }", "if ($?) ; git push ;"),
                ("Write-Host \"it's\"", "write-host \"it's\""),
                ("echo 'it''s'", "echo 'it'\\''s'"),
                ('echo "a`"b""c"', 'echo "a\\"b\\"c"'),
                ("echo \"a`$b `` `\\\"", 'echo "a\\$b \\` \\\\"'),
                ("git commit -m @'\na 'b'\n'@", "git commit -m 'a '\\''b'\\'''"),
                ('echo @"\na "b" $(date)\n"@', 'echo "a \\"b\\" $(date)"'),
                ("git push `\n origin", "git push   origin"),
                ("git push # c 'x\ngit status", "git push \ngit status"),
                ("<# a #>git push", " git push"),
                ("echo ${env:ProgramFiles(x86)} @{a='b;c'}", "echo ${env:ProgramFiles(x86)} (a='b;c')"),
                ("echo $(git push)", "echo $(git push)"),
                ("echo “curly; git push”", 'echo "curly; git push"'),
                ("echo ‘curly; git push’", "echo 'curly; git push'"),
                # An assignment, a cast and a path are not the command: what runs is read.
                ("$out = git push 2>&1", "git push 2>&1"),
                ("$x=git push", "git push"),
                ("[string]$o = git push origin work", "git push origin work"),
                ("[string[]]$o += git.exe push", "git push"),
                ("$a = $b = git push", "git push"),
                ("cd x; ${y} = gh pr create --fill", "cd x; gh pr create --fill"),
                ("$x = 'git push'", "'git push'"),
                ("'git push' | Out-File a.txt", "'git push' | out-file a.txt"),
                (r"git --work-tree=C:\x push", r"git --work-tree='C:\x' push"),
                (r"git -C C:\x push", r"git -C 'C:\x' push"),
                (r'& "$env:ProgramFiles\Git\cmd\git.exe" push', "& git push"),
                ("Start-Process git -ArgumentList 'push','origin' -Wait", "git push origin"),
                ("Start-Process -FilePath git.exe -ArgumentList 'push -u origin work'", "git push -u origin work"),
                ("saps gh -Args @('pr','create')", "gh pr create"),
                ("Start-Process git -ArgumentList $args", "Start-Process git -ArgumentList $args")):
            with self.subTest(command=command):
                self.assertEqual(GUARD.powershell_command(command), expected)
        # What does not parse is scanned as written, as a Bash line is.
        for command in ("git push 'oops", 'git push "oops', "git push )", "echo (", "echo ${x", "<# git push",
                        "echo @'\nbody", "(" * 3000):
            with self.subTest(command=command[:20]):
                self.assertEqual(GUARD.powershell_command(command), command)

    def test_powershell_classification_time_is_linear(self):
        unit = " ; ".join(("git commit -m 'a''b' -m \"c`\"d $(e 'f')\"", "Write-Host @'\nx | y ; z\n'@",
                           "if ($a) { & 'C:\\Program Files\\Git\\cmd\\git.exe' status } else { gh pr view 1 }",
                           "foreach ($i in @{a='b'; c=(1,2)}) { Write-Output \"$i\" } # a ' comment",
                           "[string[]]$o = $a.b[0] += git push", "Start-Process git -ArgumentList 'push','x' -Wait"))
        command = (unit + "\n") * (5000 // (len(unit) + 1))
        for text in (command, "'" + command, "(" * 5000, "<#" * 2500, "[" * 5000 + "$x = git push",
                     "$x = " * 1000 + "git push", "[a[" * 2000 + "]$x ="):
            with self.subTest(text=text[:12]):
                started = time.perf_counter()
                powershell_kind(text)
                self.assertLess(time.perf_counter() - started, 0.5)

    def test_blanking_keeps_quotes_and_length(self):
        command = "grep -E '(npm test|x)' f && git commit -m \"a; $(date) | b\""
        blanked = GUARD.scannable(command)
        self.assertEqual(len(blanked), len(command))
        self.assertEqual(blanked, "grep -E '            ' f && git commit -m \"   $(date)    \"")
        for command in ("sh -c 'a|b'", "grep 'open", "grep x )"):
            with self.subTest(command=command):
                self.assertEqual(GUARD.scannable(command), command)

    def test_classification_time_is_linear(self):
        quoted = "'" + "x|npm ci; (" * 40 + "'"
        unit = " ; ".join(("sh " + "-o " * 40, "grep " + "-o " * 30 + quoted,
                           'git commit -m "' + "a|b $(c 'd') `e` " * 4 + '"', "rg " + "'' " * 30,
                           "echo $(" + "$(" * 20 + ")" * 20 + ")", "echo " + quoted + " | head" * 10))
        balanced = (unit + " ; ") * (5000 // (len(unit) + 3))
        balanced += " " * (5000 - len(balanced))
        for command in (balanced, "rg '" + balanced[4:]):
            with self.subTest(parses=command is balanced):
                self.assertEqual(len(command), 5000)
                self.assertEqual(GUARD.shell_segments(command) is not None, command is balanced)
                started = time.perf_counter()
                bash_kind(command)
                self.assertLess(time.perf_counter() - started, 0.5)
        self.assertNotEqual(GUARD.scannable(balanced), balanced)

    def test_github_publish_tools_are_guarded(self):
        for name in ("mcp__github__create_pull_request", "mcp__github__push_files",
                     "mcp__github__create_or_update_file"):
            with self.subTest(name=name):
                self.assertEqual(self.pre(name, {"owner": "o"}, session=name).returncode, 2)
        self.assertEqual(self.pre("mcp__github__pull_request_read", {}, session="read").returncode, 0)
        self.assertEqual(self.pre("Read", {"file_path": "x"}, session="read2").returncode, 0)

    def test_ci_dispatch_and_subtasks_are_spend(self):
        for name, tool_input in (("mcp__github__actions_run_trigger", {"method": "run_workflow"}),
                                 ("mcp__claude-code-remote__create_session", {"prompt": "x"}),
                                 ("Workflow", {"script": "x"}),
                                 ("Agent", {"subagent_type": "general-purpose", "prompt": "x"}),
                                 ("Agent", {"prompt": "x"})):
            with self.subTest(name=name, tool_input=tool_input):
                result = self.pre(name, tool_input, session=f"{name}{tool_input}")
                self.assertEqual(result.returncode, 2)
                self.assertIn("starts CI or dispatches a subtask", result.stderr)
        for kind in ("Explore", "Plan", "claude-code-guide"):
            with self.subTest(agent=kind):
                self.assertEqual(self.pre("Agent", {"subagent_type": kind}, session=kind).returncode, 0)
        # One kind per session: a build after a dispatch passes.
        self.assertEqual(self.pre("Workflow", {}, session="mixed").returncode, 2)
        self.assertEqual(self.bash("npm ci", session="mixed").returncode, 0)

    def test_repository_edits_are_guarded(self):
        inside = str(self.project / "scripts" / "x.py")
        for name, tool_input in (("Edit", {"file_path": inside}), ("Write", {"file_path": "docs/a.md"}),
                                 ("NotebookEdit", {"notebook_path": str(self.project / "n.ipynb")})):
            with self.subTest(name=name):
                result = self.pre(name, tool_input, session=f"edit-{name}")
                self.assertEqual(result.returncode, 2)
                self.assertIn("changes a repository file", result.stderr)
        outside = str(Path(self.tmp.name) / "scratch" / "notes.md")
        for tool_input in ({"file_path": outside}, {"file_path": str(self.project / ".whimwren" / "x.json")},
                           {"file_path": str(self.project / ".git" / "config")},
                           {"file_path": str(self.project / ".." / "elsewhere.txt")}, {}):
            with self.subTest(tool_input=tool_input):
                self.assertEqual(self.pre("Write", tool_input, session=f"out-{tool_input}").returncode, 0)
        # Edits and publishing are reported separately.
        self.assertEqual(self.pre("Edit", {"file_path": inside}, session="both").returncode, 2)
        self.assertEqual(self.bash("git push", session="both").returncode, 2)
        # A unique own-session cached claim can clear the local coverage
        # reminder only; Native holder/key authorization remains separate.
        current={**claim(),"write_set":["scripts/x.py"]}
        self.post("mcp__Whimwren__whimwren_work_claim", committed(current))
        self.assertEqual(self.pre("Edit", {"file_path": inside}).returncode, 0)

    def test_structured_uncovered_edits_block_every_time_even_with_a_live_claim_or_env_id(self):
        self.post("mcp__Whimwren__whimwren_work_claim",committed(claim()))
        for name,tool_input in [("Edit",{"file_path":"source/new.py"}),
                               ("Write",{"file_path":"source/new.py"}),
                               ("NotebookEdit",{"notebook_path":"source/new.ipynb"})]:
            for unused in range(2):
                result=self.pre(name,tool_input,env={**self.env,"WHIMWREN_WORK_CLAIM":CLAIM_ID})
                self.assertEqual(result.returncode,2)
                self.assertIn("generated write_set union",result.stderr)
                self.assertIn("scripts/hooks/whimwren_work_claim_guard.py",result.stderr)
                self.assertIn(tool_input.get("file_path") or tool_input["notebook_path"],result.stderr)

    def test_edit_union_preserves_task_scope_other_pr_resources_and_never_prints_or_stores_a_key(self):
        current={**claim(),"context_key":"project:55555555-5555-4555-8555-555555555555",
                 "write_set":["source/other-pr.py","planned/**","record:fixture"]}
        body={**committed(current),"lease_key":"fixture-only-private-key"}
        self.post("mcp__Whimwren__whimwren_work_claim",body)
        result=self.pre("Write",{"file_path":"source/new.py"})
        self.assertEqual(result.returncode,2)
        line=next(line for line in result.stderr.splitlines() if line.startswith("whimwren_work_renew public arguments: "))
        proposal=json.loads(line.split(": ",1)[1])
        self.assertEqual(proposal,{"scope":current["context_key"],"claim_id":CLAIM_ID,"fence":1,"lease_version":1,
                                   "write_set":["planned/**","record:fixture","source/new.py","source/other-pr.py"]})
        self.assertNotIn("fixture-only-private-key",result.stderr+json.dumps(self.stored()))
        self.assertIn("not Native holder authorization",result.stderr)

    def test_other_session_draining_expired_or_ambiguous_claims_cannot_select_an_edit_renewal(self):
        for current,session in [(claim(),"other-session"),(claim(status="DRAINING"),"s1"),
                                (claim(expires=timedelta(seconds=-2)),"s1")]:
            self.post("mcp__Whimwren__whimwren_work_claim",committed(current))
            result=self.pre("Write",{"file_path":"source/new.py"},session=session)
            self.assertEqual(result.returncode,2)
            self.assertNotIn("whimwren_work_renew public arguments: ",result.stderr)
        self.post("mcp__Whimwren__whimwren_work_claim",committed(claim()))
        self.post("mcp__Whimwren__whimwren_work_claim",committed(claim(claim_id="22222222-2222-4222-8222-222222222222")))
        ambiguous=self.pre("Edit",{"file_path":"source/new.py"})
        self.assertEqual(ambiguous.returncode,2)
        self.assertNotIn("whimwren_work_renew public arguments: ",ambiguous.stderr)

    def test_structured_patch_move_derives_both_targets_and_preserves_existing_resources(self):
        self.post("mcp__Whimwren__whimwren_work_claim",committed({**claim(),"write_set":["source/old.py","source/other.py"]}))
        patch="*** Begin Patch\n*** Update File: source/old.py\n*** Move to: source/new.py\n@@\n-a\n+b\n*** End Patch"
        result=self.pre("functions.apply_patch",{"patch":patch})
        self.assertEqual(result.returncode,2)
        self.assertIn('"source/new.py"',result.stderr)
        self.assertIn('"source/old.py"',result.stderr)
        self.assertIn('"source/other.py"',result.stderr)
        # This handler supports a supplied patch payload; installation of the
        # original Claude matcher is deliberately outside this patch's scope.
        settings=json.loads((ROOT/".claude/settings.json").read_text(encoding="utf-8"))
        original=next(group for group in settings["hooks"]["PreToolUse"] if any(hook["command"].endswith('whimwren_work_claim_guard.py"') for hook in group["hooks"]))
        self.assertIsNone(re.fullmatch(original["matcher"],"functions.apply_patch"))

    def test_edit_uses_actual_host_cwd_and_a_successful_union_update_clears_only_the_local_finding(self):
        (self.project/"nested").mkdir()
        current={**claim(),"write_set":["nested/old.py"]}
        self.post("mcp__Whimwren__whimwren_work_claim",committed(current))
        payload={"hook_event_name":"PreToolUse","cwd":str(self.project/"nested"),"tool_name":"Write","tool_input":{"file_path":"new.py"}}
        blocked=self.run_hook(payload);self.assertEqual(blocked.returncode,2)
        self.assertIn('"nested/new.py"',blocked.stderr)
        current["write_set"].append("nested/new.py");current["lease_version"]=2
        self.post("mcp__Whimwren__whimwren_work_renew",committed(current))
        self.assertEqual(self.run_hook(payload).returncode,0)
        self.assertNotIn("holder_edit_authorized",json.dumps(self.stored()))

    def test_no_environment_variable_allows_or_switches_off(self):
        for name, value in (("WHIMWREN_WORK_CLAIM", CLAIM_ID), ("WHIMWREN_WORK_CLAIM_GUARD", "off")):
            with self.subTest(name=name):
                env = {**self.env, name: value}
                self.assertEqual(self.bash("git push", session=name, env=env).returncode, 2)
                self.assertNotIn(name, self.bash("git push", session="text", env=env).stderr)

    # PostToolUse -> PreToolUse ----------------------------------------------

    def test_recorded_claim_allows_and_shapes_are_parsed(self):
        shapes = {
            "structured": {"content": [{"type": "text", "text": "{}"}], "structuredContent": committed(claim())},
            "content": [{"type": "text", "text": json.dumps(committed(claim()))}],
            "text": json.dumps(committed(claim())),
            "object": committed(claim()),
        }
        for label, response in shapes.items():
            with self.subTest(shape=label):
                (self.project / ".whimwren" / "work-claim.json").unlink(missing_ok=True)
                self.assertEqual(self.post("mcp__Whimwren__whimwren_work_claim", response).returncode, 0)
                self.assertIn(CLAIM_ID, self.stored())
                self.assertEqual(self.bash("git push", session=f"after-{label}").returncode, 0)

    def test_rejected_claim_is_not_recorded(self):
        rejected = {"status": "rejected", "error_code": "work_claim_conflict", "conflicts": []}
        self.post("mcp__Whimwren__whimwren_work_claim", rejected)
        self.assertEqual(self.stored(), {})
        self.assertEqual(self.bash("git push").returncode, 2)

    def test_expired_claim_does_not_count(self):
        self.post("mcp__Whimwren__whimwren_work_claim", committed(claim(expires=-timedelta(minutes=1))))
        self.assertEqual(self.bash("git push").returncode, 2)

    def test_release_and_draining(self):
        self.post("mcp__Whimwren__whimwren_work_claim", committed(claim()))
        self.post("mcp__Whimwren__whimwren_work_release", committed(claim(status="DRAINING")))
        self.assertEqual(self.stored()[CLAIM_ID]["status"], "DRAINING")
        self.assertEqual(self.bash("git push", session="draining").returncode, 0)
        self.post("mcp__Whimwren__whimwren_work_release", committed(claim(status="RELEASED")))
        self.assertEqual(self.stored(), {})
        self.assertEqual(self.bash("git push", session="released").returncode, 2)

    def test_renew_updates_and_takeover_replaces(self):
        self.post("mcp__Whimwren__whimwren_work_claim", committed(claim()))
        renewed = {**claim(), "lease_version": 2}
        self.post("mcp__Whimwren__whimwren_work_renew", committed(renewed))
        self.assertEqual(self.stored()[CLAIM_ID]["lease_version"], 2)
        new_id = "2bd72d4d-d2f8-4459-b3a7-c0521258e405"
        self.post("mcp__Whimwren__whimwren_work_takeover", committed(claim(claim_id=new_id)), {"claim_id": CLAIM_ID})
        self.assertEqual(set(self.stored()), {new_id})

    def test_lease_key_is_never_stored(self):
        # The claim's private lease key (contract §1.7, migration 20261005190000)
        # stays in the session: neither the answer's key nor a renewal's input
        # reaches .whimwren/work-claim.json.
        key = "whimwren_lk_" + "a" * 64
        self.post("mcp__Whimwren__whimwren_work_claim", {**committed(claim()), "lease_key": key})
        self.post("mcp__Whimwren__whimwren_work_renew", {**committed({**claim(), "lease_version": 2}), "transferred": True},
                  {"claim_id": CLAIM_ID, "lease_key": key})
        self.assertEqual(self.stored()[CLAIM_ID]["lease_version"], 2)
        self.assertNotIn(key, (self.project / ".whimwren" / "work-claim.json").read_text(encoding="utf-8"))

    def test_other_tools_are_ignored(self):
        self.post("mcp__Whimwren__whimwren_record_mutate", committed(claim()))
        self.assertEqual(self.stored(), {})

    # SessionStart -----------------------------------------------------------

    def session_start(self, env: dict | None = None) -> str:
        result = self.run_hook({"hook_event_name": "SessionStart", "source": "startup"}, env)
        self.assertEqual(result.returncode, 0, result.stderr)
        output = json.loads(result.stdout)["hookSpecificOutput"]
        self.assertEqual(output["hookEventName"], "SessionStart")
        return output["additionalContext"]

    def test_session_start_without_token(self):
        self.post("mcp__Whimwren__whimwren_work_claim", committed(claim()))
        text = self.session_start()
        self.assertIn("whimwren_work_claim", text)
        self.assertIn("Native resolves a discovered PR", text)
        self.assertIn(CLAIM_ID, text)
        self.assertIn("whimwren_session_resume", text)

    def test_session_start_reads_live_claims(self):
        seen = {}
        live = {"status": "ok", "active_work_claims": [claim(claim_id="3bd72d4d-d2f8-4459-b3a7-c0521258e405")]}

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):  # noqa: N802
                seen["path"] = self.path
                seen["apikey"] = self.headers.get("apikey")
                seen["body"] = json.loads(self.rfile.read(int(self.headers["content-length"])))
                payload = json.dumps(live).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            def log_message(self, *args):
                pass

        server = HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        env = {**self.env, "WHIMWREN_CONTEXT_READ_TOKEN": "whimwren_bnd_test",
               "WHIMWREN_SUPABASE_URL": f"http://127.0.0.1:{server.server_port}",
               "WHIMWREN_SUPABASE_PUBLISHABLE_KEY": "sb_publishable_test"}
        text = self.session_start(env)
        self.assertIn("3bd72d4d-d2f8-4459-b3a7-c0521258e405", text)
        self.assertEqual(seen["path"], "/rest/v1/rpc/whimwren_work_claims_active_v1")
        self.assertEqual(seen["apikey"], "sb_publishable_test")
        self.assertEqual(seen["body"]["p_token_hash"], hashlib.sha256(b"whimwren_bnd_test").hexdigest())

    def test_session_start_degrades_when_whimwren_is_unreachable(self):
        env = {**self.env, "WHIMWREN_CONTEXT_READ_TOKEN": "whimwren_bnd_test",
               "WHIMWREN_SUPABASE_URL": "http://127.0.0.1:9", "WHIMWREN_SUPABASE_PUBLISHABLE_KEY": "sb_publishable_test"}
        self.assertIn("unavailable", self.session_start(env))
        insecure = {**env, "WHIMWREN_SUPABASE_URL": "http://example.com"}
        self.assertIn("unavailable", self.session_start(insecure))

    def test_public_config_is_read_from_the_repository_file(self):
        source = self.project / "apps" / "whimwren-cloud" / "app"
        source.mkdir(parents=True)
        (source / "supabase-public-config.ts").write_text(
            'x\n    return { url: "https://127.0.0.1:9", key: "sb_publishable_test" };\n', encoding="utf-8")
        env = {**self.env, "WHIMWREN_CONTEXT_READ_TOKEN": "whimwren_bnd_test"}
        self.assertIn("reading live claims failed", self.session_start(env))

    def test_bad_payloads_are_ignored(self):
        for raw in ("", "not json", "[]"):
            result = subprocess.run([sys.executable, str(HOOK)], input=raw, text=True,
                                    capture_output=True, env=self.env, timeout=30)
            self.assertEqual(result.returncode, 0)


# Agent messages (agent-contract §1.7, AgentMessaging.v0.1 step 2) ----------

INBOX = {"unread_count": 1, "open_request_count": 1, "awaiting_reply_count": 0,
         "latest_unread": [{"message_id": "m1", "kind": "request", "subject": "release apps/x?"}]}
EMPTY_INBOX = {"unread_count": 0, "open_request_count": 0, "awaiting_reply_count": 0, "latest_unread": []}


def call(use_id: str, name: str, tool_input: dict | None = None) -> dict:
    return {"type": "assistant", "message": {"content": [
        {"type": "tool_use", "id": use_id, "name": f"mcp__Whimwren__{name}", "input": tool_input or {}}]}}


def result(use_id: str, body: dict, is_error: bool = False) -> dict:
    return {"type": "user", "message": {"content": [
        {"type": "tool_result", "tool_use_id": use_id, "is_error": is_error,
         "content": [{"type": "text", "text": json.dumps(body)}]}]}}


class AgentInboxTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.env = {**os.environ, "TMPDIR": self.tmp.name, "CLAUDE_PROJECT_DIR": self.tmp.name}
        self.env.pop("WHIMWREN_WORK_CLAIM_GUARD", None)
        self.transcript = Path(self.tmp.name) / "session.jsonl"

    def run_hook(self, payload: dict) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, str(HOOK)], input=json.dumps({"session_id": "s1", **payload}),
                              text=True, capture_output=True, env=self.env, timeout=30)

    def stop(self, entries: list[dict]) -> subprocess.CompletedProcess:
        self.transcript.write_text("\n".join(json.dumps(e) for e in entries) + "\n", encoding="utf-8")
        return self.run_hook({"hook_event_name": "Stop", "transcript_path": str(self.transcript),
                              "stop_hook_active": False})

    def post(self, name: str, response) -> subprocess.CompletedProcess:
        return self.run_hook({"hook_event_name": "PostToolUse", "tool_name": f"mcp__Whimwren__{name}",
                              "tool_input": {}, "tool_response": response})

    def test_resume_and_renew_with_waiting_messages_add_a_reminder(self):
        for name, body in (("whimwren_session_resume", {"session_token": "t", "agent_inbox": INBOX}),
                           ("whimwren_work_renew", {"status": "committed", "claim": claim(), "agent_inbox": INBOX})):
            for response in (body, [{"type": "text", "text": json.dumps(body)}]):
                with self.subTest(name=name, shape=type(response).__name__):
                    out = self.post(name, response)
                    self.assertEqual(out.returncode, 0, out.stderr)
                    context = json.loads(out.stdout)["hookSpecificOutput"]
                    self.assertEqual(context["hookEventName"], "PostToolUse")
                    self.assertIn("1 request(s) to you not yet answered", context["additionalContext"])
                    self.assertIn("whimwren_agent_message_send reply_to", context["additionalContext"])
                    self.assertIn("reconnect the Whimwren connector", context["additionalContext"])

    def test_disabled_inbox_reminder_requires_reading_without_replies(self):
        disabled = {**INBOX, "messages_enabled": False}
        for name, body in (("whimwren_session_resume", {"session_token": "t", "agent_inbox": disabled}),
                           ("whimwren_work_renew", {"status": "committed", "claim": claim(), "agent_inbox": disabled})):
            for response in (body, {"structuredContent": body}, [{"type": "text", "text": json.dumps(body)}]):
                with self.subTest(name=name, shape=type(response).__name__):
                    out = self.post(name, response)
                    self.assertEqual(out.returncode, 0, out.stderr)
                    text = json.loads(out.stdout)["hookSpecificOutput"]["additionalContext"]
                    self.assertIn("read them with whimwren_agent_inbox", text)
                    self.assertIn("do not send or reply", text)
                    self.assertIn("Tell the Owner in one line whom you need to reach and why", text)
                    self.assertIn("Do not ask the Owner to turn the switch on", text)
                    self.assertNotIn("whimwren_agent_message_send", text)
                    self.assertNotIn("answer each request", text)

    def test_disabled_unread_or_open_requests_still_need_a_read(self):
        for unread in (0, 1):
            for name in ("whimwren_session_resume", "whimwren_work_renew"):
                with self.subTest(unread=unread, name=name):
                    use_id = f"disabled-{name}-{unread}"
                    inbox = {**INBOX, "unread_count": unread, "messages_enabled": False}
                    body = {"status": "committed", "claim": claim(), "agent_inbox": inbox}
                    entries = [call(use_id, name), result(use_id, body)]
                    out = self.stop(entries)
                    self.assertEqual(out.returncode, 2, out.stderr)
                    self.assertIn("you have not read them", out.stderr)
                    self.assertIn("do not send or reply", out.stderr)
                    self.assertNotIn("whimwren_agent_message_send", out.stderr)
                    self.assertNotIn("answered them in another way", out.stderr)
                    read = entries + [call("i1", "whimwren_agent_inbox"), result("i1", {"status": "ok"})]
                    self.assertIsNone(GUARD.inbox_finding(read), "disabled open requests need no reply")
                    self.assertEqual(self.stop(read).returncode, 0)

    def test_disabled_failed_reads_do_not_settle_unread_messages(self):
        for index, (body, is_error) in enumerate((( {"error": "insufficient_scope"}, True),
                                                 ({"status": "rejected", "error_code": "insufficient_scope"}, False))):
            with self.subTest(body=body):
                use_id = f"disabled-read-{index}"
                inbox = {**INBOX, "messages_enabled": False}
                entries = [call(use_id, "whimwren_session_resume"),
                           result(use_id, {"session_token": "t", "agent_inbox": inbox}),
                           call("i1", "whimwren_agent_inbox"), result("i1", body, is_error)]
                out = self.stop(entries)
                self.assertEqual(out.returncode, 2, out.stderr)
                self.assertIn("you have not read them", out.stderr)
                self.assertNotIn("whimwren_agent_message_send", out.stderr)

    def test_disabled_send_overrides_a_prior_enabled_summary(self):
        rejection = {"status": "rejected", "error_code": "agent_messages_disabled"}
        responses = (rejection, {"error": "agent_messages_disabled"},
                     {"error": {"code": "agent_messages_disabled"}},
                     {"structuredContent": rejection, "isError": True},
                     {"content": [{"type": "text", "text": json.dumps(rejection)}], "isError": True})
        for response in responses:
            with self.subTest(response=response):
                entries = [call("r1", "whimwren_session_resume"),
                           result("r1", {"session_token": "t", "agent_inbox": {**INBOX, "messages_enabled": True}}),
                           call("i1", "whimwren_agent_inbox"), result("i1", {"status": "ok"}),
                           call("s1", "whimwren_agent_message_send", {"reply_to": "m1"}), result("s1", response, True)]
                self.assertIsNone(GUARD.inbox_finding(entries))
                self.assertEqual(self.stop(entries).returncode, 0)
                unread = entries[:2] + entries[4:]
                finding = GUARD.inbox_finding(unread)
                self.assertIsNotNone(finding, "a refused send does not settle an unread inbox")
                self.assertIn("do not send or reply", finding[1])
                self.assertNotIn("whimwren_agent_message_send", finding[1])

    def test_newest_enabled_summary_requires_replies_again(self):
        disabled = {**INBOX, "messages_enabled": False}
        for explicit in (False, True):
            with self.subTest(explicit=explicit):
                enabled = {**INBOX, **({"messages_enabled": True} if explicit else {})}
                use_id = f"reenabled-{explicit}"
                entries = [call("r1", "whimwren_session_resume"),
                           result("r1", {"session_token": "t", "agent_inbox": disabled}),
                           call("i1", "whimwren_agent_inbox"), result("i1", {"status": "ok"}),
                           call("s1", "whimwren_agent_message_send", {"reply_to": "m1"}),
                           result("s1", {"status": "rejected", "error_code": "agent_messages_disabled"}),
                           call(use_id, "whimwren_work_renew"),
                           result(use_id, {"status": "committed", "claim": claim(), "agent_inbox": enabled}),
                           call("i2", "whimwren_agent_inbox"), result("i2", {"status": "ok"})]
                out = self.stop(entries)
                self.assertEqual(out.returncode, 2, out.stderr)
                self.assertIn("you have not answered any of the requests", out.stderr)
                self.assertIn("whimwren_agent_message_send reply_to", out.stderr)
                self.assertNotIn("Agent messages are disabled", out.stderr)
                replied = entries + [call("s2", "whimwren_agent_message_send", {"reply_to": "m1"}),
                                     result("s2", {"status": "committed"})]
                self.assertIsNone(GUARD.inbox_finding(replied))
                self.assertEqual(self.stop(replied).returncode, 0)

    def test_nothing_waiting_adds_nothing(self):
        for body in ({"session_token": "t", "agent_inbox": EMPTY_INBOX},
                     {"session_token": "t", "agent_inbox": None, "agent_inbox_unavailable": True},
                     {"session_token": "t"}):
            out = self.post("whimwren_session_resume", body)
            self.assertEqual((out.returncode, out.stdout), (0, ""), out.stderr)
        out = self.post("whimwren_record_list", {"agent_inbox": INBOX})
        self.assertEqual((out.returncode, out.stdout), (0, ""))

    def test_stop_blocks_once_while_messages_are_unread(self):
        entries = [call("r1", "whimwren_session_resume"), result("r1", {"session_token": "t", "agent_inbox": INBOX})]
        first = self.stop(entries)
        self.assertEqual(first.returncode, 2)
        self.assertIn("you have not read them", first.stderr)
        self.assertEqual(self.stop(entries).returncode, 0, "reported once")

    def test_a_read_without_a_reply_still_owes_the_answer(self):
        entries = [call("r1", "whimwren_session_resume"), result("r1", {"session_token": "t", "agent_inbox": INBOX}),
                   call("i1", "whimwren_agent_inbox", {"session_ref": "s1"}), result("i1", {"status": "ok", "messages": []})]
        out = self.stop(entries)
        self.assertEqual(out.returncode, 2)
        self.assertIn("you have not answered any of the requests", out.stderr)

    def test_a_committed_reply_settles_it(self):
        entries = [call("n1", "whimwren_work_renew"),
                   result("n1", {"status": "committed", "claim": claim(), "agent_inbox": INBOX}),
                   call("i1", "whimwren_agent_inbox"), result("i1", {"status": "ok", "messages": []}),
                   call("s1", "whimwren_agent_message_send", {"reply_to": "m1", "body": "releasing now"}),
                   result("s1", {"status": "committed", "receipt_id": "x"})]
        self.assertEqual(self.stop(entries).returncode, 0)

    def test_failed_reads_and_replies_do_not_count(self):
        base = [call("r1", "whimwren_session_resume"), result("r1", {"session_token": "t", "agent_inbox": INBOX})]
        out = self.stop(base + [call("i1", "whimwren_agent_inbox"), result("i1", {"error": "insufficient_scope"}, True)])
        self.assertIn("you have not read them", out.stderr)
        out = self.stop(base + [call("i1", "whimwren_agent_inbox"), result("i1", {"status": "ok"}),
                                call("s1", "whimwren_agent_message_send", {"reply_to": "m1"}),
                                result("s1", {"status": "rejected", "error_code": "agent_message_not_participant"})])
        self.assertIn("you have not answered", out.stderr)
        out = self.stop(base[:0] + [call("r2", "whimwren_session_resume"),
                                    result("r2", {"session_token": "t", "agent_inbox": INBOX}),
                                    call("i1", "whimwren_agent_inbox"), result("i1", {"status": "ok"}),
                                    call("s1", "whimwren_agent_message_send", {"to": {"claim_id": CLAIM_ID}}),
                                    result("s1", {"status": "committed"})])
        self.assertIn("you have not answered", out.stderr, "a new message is not a reply")

    def test_a_later_empty_report_clears_an_earlier_one(self):
        entries = [call("r1", "whimwren_session_resume"), result("r1", {"session_token": "t", "agent_inbox": INBOX}),
                   call("r2", "whimwren_session_resume"), result("r2", {"session_token": "t", "agent_inbox": EMPTY_INBOX})]
        self.assertEqual(self.stop(entries).returncode, 0)

    def test_unread_info_needs_only_a_read(self):
        info = {**INBOX, "open_request_count": 0}
        entries = [call("r1", "whimwren_session_resume"), result("r1", {"session_token": "t", "agent_inbox": info})]
        self.assertEqual(self.stop(entries).returncode, 2)
        self.assertEqual(self.stop(entries + [call("i1", "whimwren_agent_inbox"),
                                              result("i1", {"status": "ok"})]).returncode, 0)

    def test_no_off_switch_and_odd_transcripts(self):
        entries = [call("r1", "whimwren_session_resume"), result("r1", {"session_token": "t", "agent_inbox": INBOX})]
        self.env["WHIMWREN_WORK_CLAIM_GUARD"] = "off"
        self.assertEqual(self.stop(entries).returncode, 2)
        self.env.pop("WHIMWREN_WORK_CLAIM_GUARD")
        self.transcript.write_text("not json\n{\"type\": \"user\", \"message\": 5}\n", encoding="utf-8")
        out = self.run_hook({"hook_event_name": "Stop", "transcript_path": str(self.transcript)})
        self.assertEqual(out.returncode, 0, out.stderr)
        out = self.run_hook({"hook_event_name": "Stop", "transcript_path": str(Path(self.tmp.name) / "missing")})
        self.assertEqual(out.returncode, 0, out.stderr)

    def test_settings_run_it_on_stop_and_after_resume(self):
        settings = json.loads((ROOT / ".claude" / "settings.json").read_text(encoding="utf-8"))
        hooks = settings["hooks"]
        stop = [hook["command"] for group in hooks["Stop"] for hook in group["hooks"]]
        self.assertTrue(any(command.endswith('whimwren_work_claim_guard.py"') for command in stop))
        resume = [hook["command"] for group in hooks["PostToolUse"]
                  if group["matcher"] == "mcp__.*__whimwren_session_resume" for hook in group["hooks"]]
        self.assertTrue(any(command.endswith('whimwren_work_claim_guard.py"') for command in resume))


LAUNCHER = ROOT / "scripts" / "hooks" / "run_python.sh"
STUB = "#!/bin/sh\nexit 49\n"  # what the Windows Store python3 alias does


class HookLauncherTest(unittest.TestCase):
    """scripts/hooks/run_python.sh and the hook registrations that use it."""

    def setUp(self) -> None:
        self.sh = shutil.which("sh")
        if not self.sh:
            self.skipTest("sh is not available")
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.bin = Path(self.tmp.name) / "bin"
        self.bin.mkdir()
        self.script = Path(self.tmp.name) / "hook.py"
        self.script.write_text("import sys\nsys.stdout.write(sys.stdin.read().upper())\nsys.exit(3)\n",
                               encoding="utf-8")

    def fake(self, name: str, body: str) -> None:
        path = self.bin / name
        path.write_text(body, encoding="utf-8", newline="\n")
        path.chmod(0o755)

    def launch(self, **overrides: str) -> subprocess.CompletedProcess:
        env = {k: v for k, v in os.environ.items() if k != "WHIMWREN_HOOK_PYTHON"}
        env["PATH"] = str(self.bin) + os.pathsep + env.get("PATH", "")
        env.update(overrides)
        return subprocess.run([self.sh, str(LAUNCHER), str(self.script)], input="payload", text=True,
                              capture_output=True, env=env, timeout=60)

    def test_settings_run_every_hook_through_the_launcher(self):
        settings = json.loads((ROOT / ".claude" / "settings.json").read_text(encoding="utf-8"))
        prefix = 'sh "$CLAUDE_PROJECT_DIR/scripts/hooks/run_python.sh" "$CLAUDE_PROJECT_DIR/'
        commands = [hook["command"] for groups in settings["hooks"].values()
                    for group in groups for hook in group["hooks"]]
        self.assertEqual(len(commands), 8)
        for command in commands:
            with self.subTest(command=command):
                self.assertTrue(command.startswith(prefix), command)
                target = command[len(prefix):].rstrip('"')
                self.assertTrue((ROOT / target).is_file(), target)

    def test_stub_interpreters_are_skipped(self):
        for name in ("python3", "py"):
            self.fake(name, STUB)
        self.fake("python", f'#!/bin/sh\nexec "{Path(sys.executable).as_posix()}" "$@"\n')
        result = self.launch()
        self.assertEqual((result.returncode, result.stdout), (3, "PAYLOAD"), result.stderr)

    def test_named_interpreter_is_used_without_probing(self):
        for name in ("python3", "python", "py"):
            self.fake(name, STUB)
        # Whimwren hook reads the new interpreter override name.
        for variable in ("WHIMWREN_HOOK_PYTHON",):
            with self.subTest(variable=variable):
                result = self.launch(**{variable: sys.executable})
                self.assertEqual((result.returncode, result.stdout), (3, "PAYLOAD"), result.stderr)

    def test_no_working_interpreter_is_reported(self):
        for name in ("python3", "python", "py"):
            self.fake(name, STUB)
        result = self.launch()
        self.assertEqual(result.returncode, 1)
        self.assertIn("no working Python 3.8+ interpreter", result.stderr)
        self.assertIn("hook.py did not run", result.stderr)


class RuntimeBoundaryTest(unittest.TestCase):
    now = datetime(2026, 10, 17, 0, 0, tzinfo=timezone.utc)

    def payload(self, **changes):
        value = {**claim(), "holder_session_ref": "session_test",
                 "expires_at": (self.now + timedelta(minutes=5)).isoformat(),
                 "hard_deadline_at": (self.now + timedelta(hours=2)).isoformat(), **changes}
        return {"session_id": "session_test", "tool_name": "mcp__whimwren__whimwren_session_resume",
                "tool_response": {"status": "restored", "active_work_claims": [value]}}

    def test_own_near_lease_gets_no_reminder(self):
        # The near-expiry reminder lives only in the DESK hook, once per lease.
        for minutes in (5, 14, 29, 30, 119):
            with self.subTest(minutes=minutes):
                payload = self.payload(expires_at=(self.now + timedelta(minutes=minutes)).isoformat())
                self.assertIsNone(GUARD.runtime_reminder(payload, self.now))

    def test_agent_task_text_and_old_claim_metadata_do_not_create_deadlines(self):
        payload = self.payload(expires_at=(self.now + timedelta(hours=1)).isoformat())
        payload["tool_response"]["snapshot"] = {"task": {"original_deadline_not_reset": "2026-10-16T17:07:04.656847Z"}}
        payload["tool_input"] = {"owner_deadline": "2020-01-01T00:00:00Z"}
        self.assertIsNone(GUARD.runtime_reminder(payload, self.now))

    def test_other_holder_unknown_holder_draining_and_malformed_claims_get_no_renewal(self):
        for change in ({"holder_session_ref": "another-session"}, {"holder_session_ref": None},
                       {"status": "DRAINING"}, {"status": "RELEASED"}, {"expires_at": "unknown"},
                       {"claim_id": "free text masquerading as identity"}):
            with self.subTest(change=change):
                self.assertIsNone(GUARD.runtime_reminder(self.payload(**change), self.now))

    def test_real_chain_cap_wins_over_an_apparently_live_lease(self):
        text = GUARD.runtime_reminder(self.payload(hard_deadline_at=self.now.isoformat()), self.now)
        self.assertIn("Stop new protected spending", text)
        self.assertIn("Do not renew or reclaim", text)
        self.assertNotIn("whimwren_work_renew", text)
        self.assertIn("not an Owner-imposed", text)

    def test_expired_lease_stays_expired_and_requires_lawful_recovery(self):
        text = GUARD.runtime_reminder(self.payload(expires_at=self.now.isoformat()), self.now)
        self.assertIn("lease has expired", text)
        self.assertIn("Stop work protected", text)
        self.assertNotIn("whimwren_work_renew", text)

    def test_error_and_unrelated_tool_responses_cannot_look_like_fresh_claims(self):
        payload = self.payload()
        payload["tool_response"]["status"] = "refused"
        self.assertIsNone(GUARD.runtime_reminder(payload, self.now))
        payload = self.payload()
        payload["tool_name"] = "mcp__whimwren__whimwren_record_list"
        self.assertIsNone(GUARD.runtime_reminder(payload, self.now))

    def test_real_post_hook_combines_inbox_with_expired_lease_stop_and_keeps_capability_private(self):
        with tempfile.TemporaryDirectory() as directory:
            value = {**claim(expires=timedelta(minutes=-5)), "hard_deadline_at": stamp(timedelta(hours=2)),
                     "lease_key": "private-capability-must-not-appear"}
            payload = {"hook_event_name": "PostToolUse", "session_id": "session_test", "cwd": directory,
                       "tool_name": "mcp__whimwren__whimwren_work_renew", "tool_response": {
                           **committed(value), "agent_inbox": INBOX, "lease_key": "private-capability-must-not-appear"}}
            env = {**os.environ, "CLAUDE_PROJECT_DIR": directory}
            env.pop("WHIMWREN_WORK_CLAIM_GUARD", None)
            result = subprocess.run([sys.executable, str(HOOK)], input=json.dumps(payload), text=True,
                                    capture_output=True, env=env, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr)
            context = json.loads(result.stdout)["hookSpecificOutput"]["additionalContext"]
            self.assertIn("whimwren_agent_inbox", context)
            self.assertIn("lease has expired", context)
            self.assertNotIn("private-capability", result.stdout)
            saved = (Path(directory) / GUARD.CLAIM_FILE).read_text(encoding="utf-8")
            self.assertNotIn("private-capability", saved)

    def test_mcp_outer_error_cannot_turn_valid_looking_data_into_an_expired_lease_stop(self):
        payload = self.payload(expires_at=self.now.isoformat())
        body = payload["tool_response"]
        for wrapper in ({**body}, {"structuredContent": body},
                        {"content": [{"type": "text", "text": json.dumps(body)}]}):
            with self.subTest(wrapper=list(wrapper)):
                payload["tool_response"] = {**wrapper, "isError": True}
                self.assertIsNone(GUARD.runtime_reminder(payload, self.now))
                payload["tool_response"] = {**wrapper, "isError": False}
                self.assertIn("lease has expired", GUARD.runtime_reminder(payload, self.now))


# Publish trailers (Decision 349f6e42 item 2a): before a push or a pull request,
# read the commit message and body the way stage 1 of the CI does.

PROJECT_SCOPE = "project:5d3a1c22-7f0e-4b8a-9c1d-2e3f4a5b6c7d"
OTHER_ID = "9f0e8d7c-6b5a-4c3d-8e2f-1a0b9c8d7e6f"
OWNER, REPOSITORY_NAME = GUARD.REPOSITORY.split("/")
CLAIM_LINE = f"Clued-Work-Claim: {CLAIM_ID}"
SCOPE_LINE = f"Clued-Work-Scope: {PROJECT_SCOPE}"


def project_claim(**changes) -> dict:
    return {**claim(), "context_key": PROJECT_SCOPE, **changes}


def heredoc(text: str) -> str:
    return "\"$(cat <<'EOF'\n" + text + "\nEOF\n)\""


@unittest.skipUnless(shutil.which("git"), "git is not installed")
class PublishBindingTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.project = Path(self.tmp.name) / "project"
        self.project.mkdir()
        self.env = {**os.environ, "TMPDIR": self.tmp.name, "CLAUDE_PROJECT_DIR": str(self.project),
                    "GIT_CEILING_DIRECTORIES": self.tmp.name}
        for name in ("WHIMWREN_WORK_CLAIM_GUARD", "WHIMWREN_WORK_CLAIM", "WHIMWREN_CONTEXT_READ_TOKEN"):
            self.env.pop(name, None)
        self.git("init", "-q")
        for key, value in (("user.name", "Test"), ("user.email", "test@example.invalid"),
                           ("commit.gpgsign", "false")):
            self.git("config", key, value)
        self.git("checkout", "-q", "-b", "work")
        self.post(committed(project_claim()))

    def git(self, *args: str) -> None:
        subprocess.run(["git", "-C", str(self.project), *args], check=True, capture_output=True, text=True,
                       env=self.env, timeout=30)

    def commit(self, message: str) -> None:
        self.git("commit", "-q", "--allow-empty", "-m", message)

    def run_hook(self, payload: dict, env: dict | None = None) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, str(HOOK)], input=json.dumps({"session_id": "s1", **payload}),
                              text=True, capture_output=True, env=env or self.env, timeout=30)

    def post(self, response, session: str = "s1") -> None:
        self.run_hook({"hook_event_name": "PostToolUse", "session_id": session,
                       "tool_name": "mcp__Whimwren__whimwren_work_claim", "tool_input": {}, "tool_response": response})

    def pre(self, name: str, tool_input: dict, session: str = "s1", env: dict | None = None):
        return self.run_hook({"hook_event_name": "PreToolUse", "session_id": session, "tool_name": name,
                              "tool_input": tool_input}, env)

    def bash(self, command: str, session: str = "s1", env: dict | None = None):
        return self.pre("Bash", {"command": command}, session, env)

    def powershell(self, command: str, session: str = "s1", env: dict | None = None):
        return self.pre("PowerShell", {"command": command}, session, env)


    # The retired trailer-rejection matrix is replaced by Native-bound
    # publication scenarios. Shell recognition/lease/queue protections remain.
    def test_push_text_is_explanatory_in_bash_and_powershell(self):
        self.commit("Fix without trailers")
        for n, command in enumerate(("git push -u origin work", "git -C . push origin HEAD",
                                     "git status; git push origin work",
                                     "git commit --allow-empty -m 'No scope' && git push origin work")):
            with self.subTest(command=command):
                self.assertEqual(self.bash(command, session=f"binding-bash-{n}").returncode, 0)
        for n, command in enumerate(("git push origin work", "& git push origin HEAD",
                                     "$out = git push origin work 2>&1",
                                     "Start-Process git -ArgumentList 'push','origin','work' -Wait -NoNewWindow")):
            with self.subTest(command=command):
                self.assertEqual(self.powershell(command, session=f"binding-ps-{n}").returncode, 0)

    def test_new_pr_needs_live_claim_but_not_a_preexisting_pr_binding(self):
        self.commit("First push")
        for n, body in enumerate(("Summary only", CLAIM_LINE, f"{CLAIM_LINE}\nClued-Work-Scope: global")):
            result = self.pre("mcp__github__create_pull_request",
                              {"owner": OWNER, "repo": REPOSITORY_NAME, "base": "main", "body": body},
                              session=f"new-pr-{n}")
            self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.bash("gh pr create --title x --body 'Summary only'").returncode, 0)

    def test_stale_text_does_not_revive_or_select_another_claim(self):
        stale = project_claim(claim_id=OTHER_ID, status="RELEASED")
        self.post(committed(stale))
        self.commit(f"Explanatory old claim\nClued-Work-Claim: {OTHER_ID}\nClued-Work-Scope: global")
        result = self.bash("git push origin HEAD")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("amend", result.stderr)
        self.assertNotIn("Add this line", result.stderr)

    def test_explanatory_text_cannot_replace_a_live_claim(self):
        self.post(committed(project_claim(status="RELEASED")))
        result = self.pre("mcp__github__create_pull_request",
                          {"owner": OWNER, "repo": REPOSITORY_NAME, "base": "main",
                           "body": f"Claim text\n{CLAIM_LINE}\n{SCOPE_LINE}"})
        self.assertEqual(result.returncode, 2)
        self.assertIn("no live work claim", result.stderr)

    def test_queue_ref_and_short_lease_are_no_longer_reminders(self):
        # The resident CI joins the merge queue itself, and near-expiry is
        # reminded once per lease by the DESK hook; neither blocks a push here.
        self.post(committed(project_claim(trigger_refs=["task:x"], expires_at=stamp(timedelta(minutes=30)))))
        self.commit("No explanatory authority")
        result = self.bash("git push origin HEAD")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_multiple_local_claims_do_not_make_text_an_authority(self):
        self.post(committed(project_claim(expires_at=stamp(timedelta(minutes=30)))))
        self.post(committed(project_claim(claim_id=OTHER_ID)), session="s1")
        self.commit(f"Names the short claim only\n{CLAIM_LINE}\n{SCOPE_LINE}")
        result = self.bash("git push origin HEAD")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_native_execution_is_not_authorized_by_a_guard_pass(self):
        self.commit("Body says nothing")
        result = self.bash("git push origin HEAD")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        # No admission fact, binding, private key or simulated success is
        # manufactured by this local before-PR spending guard.
        cache = json.loads((self.project / GUARD.CLAIM_FILE).read_text(encoding="utf-8"))
        self.assertNotIn("execution_authorized", json.dumps(cache))
        self.assertNotIn("head_authorization_id", json.dumps(cache))

    def test_parsers(self):
        text, bodies = GUARD.lift_heredocs("git commit -m " + heredoc("a 'quote' (and) | b") + " && git push")
        self.assertEqual(bodies, ["a 'quote' (and) | b\n"])
        self.assertIsNotNone(GUARD.shell_segments(text))
        self.assertEqual(GUARD.lift_heredocs("cat <<EOF\n$HOME\nEOF")[1], [None])
        self.assertEqual(GUARD.lift_heredocs("cat <<-EOF\n\tx\n\tEOF")[1], ["x\n"])


class MechanicalClaimDisplayTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.policy = json.loads((ROOT / "config/whimwren-mechanical-files.json").read_text(encoding="utf-8"))
        (self.root / "config").mkdir()
        self.file = self.root / "config/whimwren-mechanical-files.json"
        self.file.write_text(json.dumps(self.policy), encoding="utf-8")
        self.generated = next(p for p in self.policy["mechanical_paths"] if not p.endswith("/**"))
        self.marker = self.policy["marker_paths"][0]

    def test_generated_paths_do_not_appear_as_exclusive_source_occupancy(self):
        current = {**claim(), "context_key": self.policy["context_keys"][0],
                   "write_set": ["source/a.py", self.generated, self.marker,
                                 "apps/whimwren-cloud/worker/generated/**"]}
        rendered = GUARD.describe(current, root=self.root)
        self.assertIn("source/a.py", rendered)
        self.assertNotIn(self.generated, rendered)
        self.assertNotIn("worker/generated", rendered)
        self.assertIn(self.marker, rendered, "a hand-written marker file stays exclusive")

    def test_other_context_or_repository_keeps_same_named_source_exclusive(self):
        current = {**claim(), "context_key": "global", "write_set": ["config/whimwren-components.json"]}
        self.assertIn("whimwren-components.json", GUARD.describe(current, root=self.root))
        current.update(context_key=self.policy["context_keys"][0],
                       write_set=["repo:someone/else/config/whimwren-components.json"])
        self.assertIn("someone/else/config/whimwren-components.json", GUARD.describe(current, root=self.root))

    def test_exact_typed_repository_is_filtered_but_broad_source_glob_is_not(self):
        current = {**claim(), "context_key": self.policy["context_keys"][0], "write_set": [
            "repo:tdoljyj/cross-memory-system/" + self.generated, "apps/**",
            "apps/whimwren-cloud/worker/generated-neighbour/source.ts"]}
        rendered = GUARD.describe(current, root=self.root)
        self.assertNotIn(self.generated, rendered)
        self.assertIn("apps/**", rendered)
        self.assertIn("generated-neighbour/source.ts", rendered)

    def test_missing_or_malformed_policy_keeps_all_paths(self):
        current = {**claim(), "context_key": self.policy["context_keys"][0],
                   "write_set": ["config/whimwren-components.json"]}
        for text in ("{bad", json.dumps({**self.policy, "mechanical_paths": ["../*"]})):
            self.file.write_text(text, encoding="utf-8")
            self.assertIn("whimwren-components.json", GUARD.describe(current, root=self.root))
        self.file.unlink()
        self.assertIn("whimwren-components.json", GUARD.describe(current, root=self.root))


class ExpiredClaimBlockTest(unittest.TestCase):
    """An own-session claim whose lease ended blocks edit and publish every time until renewed or re-claimed."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.project = Path(self.tmp.name) / "project"
        (self.project / "src").mkdir(parents=True)
        for name in ("a.py", "b.py"):
            (self.project / "src" / name).write_text("x = 1\n", encoding="utf-8")
        self.env = {**os.environ, "TMPDIR": self.tmp.name, "CLAUDE_PROJECT_DIR": str(self.project)}
        for name in ("WHIMWREN_WORK_CLAIM_GUARD", "WHIMWREN_WORK_CLAIM", "WHIMWREN_CONTEXT_READ_TOKEN",
                     "WHIMWREN_SUPABASE_URL", "WHIMWREN_SUPABASE_PUBLISHABLE_KEY"):
            self.env.pop(name, None)

    def run_hook(self, payload: dict, session: str = "s1") -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, str(HOOK)], input=json.dumps({"session_id": session, **payload}),
                              text=True, capture_output=True, env=self.env, timeout=30)

    def record(self, value: dict, session: str = "s1") -> None:
        result = self.run_hook({"hook_event_name": "PostToolUse", "tool_name": "mcp__Whimwren__whimwren_work_claim",
                                "tool_input": {}, "tool_response": committed(value)}, session)
        self.assertEqual(result.returncode, 0, result.stderr)

    def resume(self, response, session: str = "s1") -> subprocess.CompletedProcess:
        return self.run_hook({"hook_event_name": "PostToolUse",
                              "tool_name": "mcp__Whimwren__whimwren_session_resume",
                              "tool_input": {}, "tool_response": response}, session)

    def push(self, session: str = "s1") -> subprocess.CompletedProcess:
        return self.run_hook({"hook_event_name": "PreToolUse", "tool_name": "Bash",
                              "tool_input": {"command": "git push origin HEAD"}}, session)

    def edit(self, name: str = "a.py", session: str = "s1") -> subprocess.CompletedProcess:
        return self.run_hook({"hook_event_name": "PreToolUse", "tool_name": "Edit",
                              "tool_input": {"file_path": str(self.project / "src" / name)}}, session)

    def stored(self) -> dict:
        path = self.project / GUARD.CLAIM_FILE
        return json.loads(path.read_text(encoding="utf-8"))["claims"] if path.exists() else {}

    def blocked(self, value: dict) -> str:
        ended = GUARD.parse_time(value["expires_at"]).astimezone(timezone.utc).strftime("%H:%MZ")
        return (f"Blocked: claim {value['claim_id'][:8]} ended {ended}. If work remains, claim the Task again, "
                "then authorize your current commit. If it was extended elsewhere, call whimwren_session_resume once.")

    def expired_claim(self, **changes) -> dict:
        return {**claim(expires=timedelta(minutes=-5)), "write_set": ["src/a.py"], **changes}

    def test_expired_own_claim_blocks_edit_and_push_every_time(self):
        value = self.expired_claim()
        self.record(value)
        expected = self.blocked(value)
        self.assertNotIn("Owner", expected)
        self.assertNotIn("lease_key", expected)
        for _ in range(3):
            with self.subTest(tool="push"):
                result = self.push()
                self.assertEqual(result.returncode, 2)
                self.assertEqual(result.stderr.strip(), expected)
            with self.subTest(tool="edit"):
                result = self.edit()
                self.assertEqual(result.returncode, 2)
                self.assertEqual(result.stderr.strip(), expected)

    def test_another_live_own_claim_lifts_the_expired_block(self):
        self.record(self.expired_claim())
        self.record({**claim(claim_id=OTHER_ID), "write_set": ["src/a.py"]})
        self.assertEqual(self.push().returncode, 0)
        self.assertEqual(self.edit().returncode, 0)

    def test_other_sessions_expired_claim_does_not_block_me(self):
        self.record(self.expired_claim(), session="s2")
        first = self.push()
        self.assertEqual(first.returncode, 2)
        self.assertIn("no live work claim", first.stderr)
        self.assertNotIn("Blocked: claim", first.stderr)
        self.assertEqual(self.push().returncode, 0)
        for _ in range(2):
            result = self.edit()
            self.assertEqual(result.returncode, 2)
            self.assertNotIn("Blocked: claim", result.stderr)

    def test_resume_updates_own_claim_time_and_unblocks(self):
        value = self.expired_claim()
        self.record(value)
        self.assertEqual(self.push().returncode, 2)
        renewed = {**value, "expires_at": stamp(timedelta(hours=2)), "hard_deadline_at": stamp(timedelta(hours=3))}
        for response in ({"status": "restored", "active_work_claims": [renewed]},
                         {"structuredContent": {"status": "restored", "active_work_claims": [renewed]}}):
            with self.subTest(wrapper="wrapped" if "structuredContent" in response else "plain"):
                self.record(value)
                result = self.resume(response)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.stored()[CLAIM_ID]["expires_at"], renewed["expires_at"])
                self.assertEqual(self.push().returncode, 0)
                self.assertEqual(self.edit().returncode, 0)

    def test_resume_empty_list_removes_own_claim_and_blocks_like_no_claim(self):
        self.record(self.expired_claim())
        result = self.resume({"status": "restored", "active_work_claims": []})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.stored(), {})
        first = self.push()
        self.assertEqual(first.returncode, 2)
        self.assertIn("no live work claim", first.stderr)
        self.assertEqual(self.push().returncode, 0)
        for _ in range(2):
            blocked = self.edit()
            self.assertEqual(blocked.returncode, 2)
            self.assertNotIn("Blocked: claim", blocked.stderr)
            self.assertIn("this changes a repository file", blocked.stderr)

    def test_resume_leaves_other_sessions_claims_alone(self):
        self.record(self.expired_claim())
        self.record({**claim(claim_id=OTHER_ID), "write_set": ["src/a.py"]}, session="s2")
        self.resume({"status": "restored", "active_work_claims": []})
        self.assertEqual(set(self.stored()), {OTHER_ID})

    def test_failed_or_unreadable_resume_changes_nothing(self):
        value = self.expired_claim()
        self.record(value)
        expected = self.blocked(value)
        for response in ({"status": "restored", "error": "boom", "active_work_claims": []},
                         {"status": "restored", "error_code": "resume_failed", "active_work_claims": []},
                         {"isError": True, "active_work_claims": []},
                         {"status": "restored"},
                         {"status": "refused", "active_work_claims": []},
                         {"content": [{"type": "text", "text": "not json"}]}):
            with self.subTest(response=response):
                self.resume(response)
                self.assertEqual(set(self.stored()), {CLAIM_ID})
                result = self.push()
                self.assertEqual(result.returncode, 2)
                self.assertEqual(result.stderr.strip(), expected)

    def test_union_message_uses_the_new_key_wording(self):
        self.record({**claim(), "write_set": ["src/a.py"]})
        result = self.edit("b.py")
        self.assertEqual(result.returncode, 2)
        self.assertIn("copied exactly at every compaction, and nowhere else", result.stderr)
        self.assertNotIn("only in session", result.stderr)


class ProjectHooksTest(unittest.TestCase):
    """Task 503ec706: registered repositories are recorded only; the Whimwren repository is unchanged."""

    OTHER = "github.com/acme/widget"
    PROJECT = "11111111-2222-4333-8444-555555555555"

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.tmp.cleanup)
        base = Path(self.tmp.name).resolve()
        self.home = base / "home"
        self.home.mkdir()
        plugin = base / "plugin"
        shutil.copytree(HOOK.parent, plugin / "hooks", ignore=shutil.ignore_patterns("__pycache__"))
        (plugin / ".claude-plugin").mkdir()
        (plugin / ".claude-plugin" / "plugin.json").write_text('{"version": "9.9.9"}', encoding="utf-8")
        self.hook = plugin / "hooks" / HOOK.name
        self.other = self.repository(base / "other", "https://GitHub.com/Acme/Widget.git")
        self.whimwren = self.repository(base / "whimwren", "git@github.com:tdoljyj/cross-memory-system.git")
        self.env = {**os.environ, "HOME": str(self.home), "USERPROFILE": str(self.home),
                    "TMPDIR": str(base), "TEMP": str(base), "TMP": str(base)}
        for name in ("WHIMWREN_WORK_CLAIM_GUARD", "WHIMWREN_WORK_CLAIM", "WHIMWREN_CONTEXT_READ_TOKEN",
                     "WHIMWREN_SUPABASE_URL", "WHIMWREN_SUPABASE_PUBLISHABLE_KEY", "CLAUDE_PROJECT_DIR"):
            self.env.pop(name, None)

    def repository(self, path: Path, url: str) -> Path:
        path.mkdir(parents=True)
        for args in (["init", "-q"], ["remote", "add", "origin", url]):
            subprocess.run(["git", "-C", str(path), *args], check=True, capture_output=True)
        return path

    def run_hook(self, project: Path, payload: dict, session: str = "s1") -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, str(self.hook)], input=json.dumps({"session_id": session, **payload}),
                              text=True, capture_output=True,
                              env={**self.env, "CLAUDE_PROJECT_DIR": str(project)})

    def pre(self, project: Path, name: str, tool_input: dict, session: str = "s1"):
        return self.run_hook(project, {"hook_event_name": "PreToolUse", "tool_name": name,
                                       "tool_input": tool_input}, session)

    def resume(self, project: Path, body: dict, session: str = "s1"):
        return self.run_hook(project, {"hook_event_name": "PostToolUse", "tool_name": "mcp__w__whimwren_session_resume",
                                       "tool_input": {}, "tool_response": body}, session)

    def settings(self, mode: str = "record", repository: str | None = None, version: int = 1) -> dict:
        return {"status": "ok", "project_hooks": [{"project_id": self.PROJECT, "repository": repository or self.OTHER,
                                                   "mode": mode, "version": version, "updated_at": "x"}]}

    def cache(self) -> Path:
        return self.home / ".whimwren" / "project-hooks.json"

    def records(self, name: str = "github.com_acme_widget") -> list[dict]:
        path = self.home / ".whimwren" / "hook-observe" / f"{name}.jsonl"
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []

    def assertSilent(self, result) -> None:
        self.assertEqual((result.returncode, result.stdout, result.stderr), (0, "", ""))

    def test_without_settings_another_repository_gets_nothing_and_no_files(self):
        self.assertSilent(self.pre(self.other, "Bash", {"command": "git push"}))
        self.assertSilent(self.pre(self.other, "Write", {"file_path": str(self.other / "a.txt")}))
        self.assertSilent(self.pre(self.other, "Write", {"file_path": str(self.whimwren / "a.txt")}))
        self.assertSilent(self.resume(self.other, {"status": "ok", "project_hooks": []}))
        self.assertSilent(self.resume(self.other, {"status": "ok"}))
        self.assertEqual(self.pre(self.whimwren, "Bash", {"command": "git push"}).returncode, 2)
        self.assertEqual(list(self.home.iterdir()), [])
        self.assertFalse((self.other / ".whimwren").exists())

    def test_resume_writes_and_updates_the_cache_and_a_missing_field_keeps_it(self):
        self.assertSilent(self.resume(self.other, self.settings()))
        first = self.cache().read_text(encoding="utf-8")
        entry = json.loads(first)["projects"][self.PROJECT]
        self.assertEqual(entry["repositories"][self.OTHER]["mode"], "record")
        self.assertTrue(entry["cached_at"].endswith("+08:00"))
        for body in ({"status": "ok"}, {"status": "ok", "project_hooks": []}, {"error": "x", "project_hooks": []}):
            self.resume(self.other, body)
            self.assertEqual(self.cache().read_text(encoding="utf-8"), first)
        wrapped = {"content": [{"type": "text", "text": json.dumps(self.settings("off", version=2))}]}
        self.resume(self.other, wrapped)
        stored = json.loads(self.cache().read_text(encoding="utf-8"))["projects"][self.PROJECT]["repositories"]
        self.assertEqual((stored[self.OTHER]["mode"], stored[self.OTHER]["version"]), ("off", 2))
        self.assertSilent(self.pre(self.other, "Bash", {"command": "git push"}))
        self.assertEqual(self.records(), [])

    def stored(self) -> dict:
        projects = json.loads(self.cache().read_text(encoding="utf-8"))["projects"]
        return {project: sorted(entry["repositories"]) for project, entry in projects.items()}

    def test_a_list_with_its_scope_drops_what_those_projects_no_longer_have(self):
        empty = {"status": "ok", "project_hooks": []}
        self.assertSilent(self.resume(self.other, {**empty, "project_hooks_scope": ["*"]}))
        self.assertFalse(self.cache().exists())
        self.resume(self.other, self.settings())
        self.resume(self.other, {**empty, "project_hooks_scope": ["global", "project:" + "9" * 36]})
        self.assertEqual(self.stored(), {self.PROJECT: [self.OTHER]})  # the scope does not cover the project
        self.resume(self.other, {**empty, "project_hooks_scope": ["project:" + self.PROJECT]})
        self.assertEqual(self.stored(), {})
        self.assertSilent(self.pre(self.other, "Bash", {"command": "git push"}))
        self.assertEqual(self.records(), [])

    def test_another_connection_keeps_its_projects_and_a_renamed_project_is_added_to(self):
        def answer(connection: str, project: str, repository: str, scope: list[str]) -> None:
            self.assertSilent(self.run_hook(self.other, {
                "hook_event_name": "PostToolUse", "tool_name": f"mcp__{connection}__whimwren_session_resume",
                "tool_input": {}, "tool_response": {**self.settings(repository=repository), "project_hooks_scope": scope,
                    "project_hooks": [{"project_id": project, "repository": repository, "mode": "record"}]}}))

        def cached() -> dict:
            projects = json.loads(self.cache().read_text(encoding="utf-8"))["projects"]
            return {key: sorted(value["repositories"]) for key, value in projects.items()}

        first, second, third = "github.com/a/one", "github.com/a/two", "github.com/a/three"
        answer("work", "p1", first, ["*"])
        answer("home", "p2", second, ["*"])
        self.assertEqual(cached(), {"p1": [first], "p2": [second]})
        answer("home", "p1", third, ["project:merged-away"])
        self.assertEqual(cached(), {"p1": sorted([first, third]), "p2": [second]})

    def test_git_is_asked_once_per_directory_in_one_call(self):
        asked = []
        with mock.patch.object(GUARD, "ask_remote_urls", side_effect=lambda path: asked.append(path) or ["u"]), \
                mock.patch.object(GUARD, "_remotes", {}):
            self.assertEqual([GUARD.remote_urls(self.other), GUARD.remote_urls(self.other)], [["u"], ["u"]])
        self.assertEqual(len(asked), 1)

    def test_recording_never_blocks_and_writes_codes_only(self):
        self.resume(self.other, self.settings())
        secret = "s3cret-token"
        self.assertSilent(self.pre(self.other, "Bash", {"command": f"git push https://{secret}@example.com/x"}))
        self.assertSilent(self.pre(self.other, "Bash", {"command": "git push"}))  # once per session, as enforced
        self.assertSilent(self.pre(self.other, "Bash", {"command": "npm ci"}))
        self.assertSilent(self.pre(self.other, "Write", {"file_path": str(self.other / "src" / "a.py"),
                                                          "content": secret}))
        rows = self.records()
        self.assertEqual([(row["check"], row["tool"]) for row in rows],
                         [("publish", "Bash"), ("dispatch_spend", "Bash"), ("no_claim", "Write")])
        self.assertEqual(rows[-1]["paths"], ["src/a.py"])
        self.assertEqual((rows[-1]["project"], rows[-1]["plugin_version"]), (self.PROJECT, "9.9.9"))
        self.assertNotIn(secret, json.dumps(rows))
        self.assertFalse((self.other / ".whimwren").exists())

    def test_an_unknown_mode_records(self):
        self.resume(self.other, self.settings("enforce_later"))
        self.assertSilent(self.pre(self.other, "Bash", {"command": "git push"}))
        self.assertEqual([row["check"] for row in self.records()], ["publish"])

    def test_claims_of_a_recording_repository_stay_on_this_computer(self):
        self.resume(self.other, self.settings())
        value = {**claim(), "context_key": f"project:{self.PROJECT}", "write_set": ["src/a.py"],
                 "holder_session_ref": "x"}
        result = self.run_hook(self.other, {"hook_event_name": "PostToolUse",
                                            "tool_name": "mcp__w__whimwren_work_claim",
                                            "tool_input": {}, "tool_response": committed(value)})
        self.assertSilent(result)
        self.assertFalse((self.other / ".whimwren").exists())
        self.assertIn(CLAIM_ID, (self.home / ".whimwren" / "observe-claims.json").read_text(encoding="utf-8"))
        self.assertSilent(self.pre(self.other, "Write", {"file_path": str(self.other / "src" / "a.py")}))
        self.assertEqual(self.records(), [])
        self.assertSilent(self.pre(self.other, "Write", {"file_path": str(self.other / "src" / "b.py")}))
        row, = self.records()
        self.assertEqual((row["check"], row["claim"], row["claim_project_matches"]),
                         ("write_set", CLAIM_ID[:8], True))

    def test_recording_does_not_consume_an_enforced_reminder(self):
        self.resume(self.other, self.settings())
        self.assertSilent(self.pre(self.other, "Bash", {"command": "git push"}))
        self.assertEqual(self.pre(self.whimwren, "Bash", {"command": "git push"}).returncode, 2)
        self.assertEqual([row["check"] for row in self.records("github.com_tdoljyj_cross-memory-system")],
                         ["enforced"])

    def test_whimwren_block_and_message_do_not_depend_on_the_settings(self):
        calls = (("Bash", {"command": "git push"}), ("Bash", {"command": "npm ci"}),
                 ("Write", {"file_path": str(self.whimwren / "a.txt")}))

        def answers(session: str) -> list:
            return [(r.returncode, r.stdout, r.stderr)
                    for r in (self.pre(self.whimwren, name, value, session) for name, value in calls)]

        plain = answers("a")
        self.assertEqual([item[0] for item in plain], [2, 2, 2])
        self.assertTrue(all("Whimwren work-claim guard" in item[2] for item in plain))
        self.resume(self.whimwren, self.settings("off", "github.com/tdoljyj/cross-memory-system"))
        self.assertEqual(answers("b"), plain)
        self.cache().write_text("{broken", encoding="utf-8")
        self.assertEqual(answers("c"), plain)
        self.cache().write_text('{"projects": []}', encoding="utf-8")
        self.assertEqual(answers("d"), plain)

    def test_a_record_that_cannot_be_written_changes_nothing(self):
        self.resume(self.other, self.settings())
        (self.home / ".whimwren" / "hook-observe").write_text("not a folder", encoding="utf-8")
        self.assertSilent(self.pre(self.other, "Bash", {"command": "git push"}))
        self.assertEqual(self.pre(self.whimwren, "Bash", {"command": "git push"}).returncode, 2)

    def test_editing_another_tree_is_only_recorded(self):
        self.resume(self.other, self.settings())
        self.assertSilent(self.pre(self.other, "Write", {"file_path": str(self.whimwren / "docs" / "n.md")}))
        row, = self.records("github.com_tdoljyj_cross-memory-system")
        self.assertEqual((row["check"], row["paths"]), ("other_tree", ["docs/n.md"]))
        result = self.pre(self.whimwren, "Edit", {"file_path": str(self.other / "b.py")})
        self.assertSilent(result)
        self.assertEqual([(r["check"], r["paths"]) for r in self.records()], [("other_tree", ["b.py"])])

    def test_records_rotate_and_the_report_counts_them(self):
        self.resume(self.other, self.settings())
        log = self.home / ".whimwren" / "hook-observe" / "github.com_acme_widget.jsonl"
        log.parent.mkdir(parents=True)
        log.write_text(json.dumps({"check": "publish", "time": "a"}) + "\n" + " " * 1_000_000 + "\n", encoding="utf-8")
        self.pre(self.other, "Bash", {"command": "git push"})
        self.assertEqual(len(self.records()), 1)
        self.assertTrue(log.with_name(log.name + ".1").is_file())
        report = subprocess.run([sys.executable, str(self.hook), "--observe-report"], capture_output=True,
                                text=True, encoding="utf-8", env=self.env)
        self.assertEqual(report.returncode, 0)
        self.assertIn("publish: 2", report.stdout)

    def test_repository_names_match_the_service(self):
        for url in ("https://github.com/Acme/Widget", "https://u:p@github.com:443/acme/widget.git/",
                    "git@github.com:acme/widget.git", "ssh://git@github.com/acme/widget", "github.com/acme/widget"):
            with self.subTest(url=url):
                self.assertEqual(GUARD.repository_key(url), self.OTHER)
        for url in ("acme/widget", "C:/work/widget", "/srv/git/widget.git", "github.com/a/b/c", "github.com/../b"):
            with self.subTest(url=url):
                self.assertIsNone(GUARD.repository_key(url))


if __name__ == "__main__":
    unittest.main()
