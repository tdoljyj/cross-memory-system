"""Tests for scripts/hooks/whimwren_rules.py and the standing-rule part of the Stop hook, and for the lease key
and decision reminder hooks (at the end).

A number in a case name is the scenario of docs/engineering/shared-rules-memory/README.md §7.
Every case runs the hooks as the Host does, with a temporary directory as home.
"""
from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
RULES = ROOT / "scripts" / "hooks" / "whimwren_rules.py"
GUARD = ROOT / "scripts" / "hooks" / "whimwren_capture_guard.py"
HOOKS = ROOT / "scripts" / "hooks"
PLUGIN = ROOT / "integrations" / "claude-code" / "whimwren"
TEMPLATES = json.loads((ROOT / "tests" / "fixtures" / "whimwren_rules" / "entries.json").read_text(encoding="utf-8"))

sys.path.insert(0, str(HOOKS))
import whimwren_decision_reminder as decision_reminder  # noqa: E402
import whimwren_key_reminder as key_reminder  # noqa: E402
import whimwren_key_restore as key_restore  # noqa: E402
import whimwren_key_state as key_state  # noqa: E402
import whimwren_work_claim_guard as claim_guard  # noqa: E402

RULE = "每次部署前都要先备份数据库"
RECORD = "0b7c1d2e-3f40-4a5b-8c6d-7e8f90a1b2c3"
MUTATE = "mcp__plugin_whimwren_whimwren__whimwren_record_mutate"
SEARCH = "mcp__1f2e3d4c__whimwren_memory_search"
BRIEF = "mcp__plugin_whimwren_whimwren__whimwren_rules_brief"


def fill(value, fields: dict):
    if isinstance(value, dict):
        return {key: fill(item, fields) for key, item in value.items()}
    if isinstance(value, list):
        return [fill(item, fields) for item in value]
    if isinstance(value, str) and value.startswith("$"):
        return fields[value[1:]]
    return value


def entry(kind: str, **fields) -> dict:
    fields.setdefault("uuid", str(uuid.uuid4()))
    fields.setdefault("prompt_id", str(uuid.uuid4()))
    return fill(TEMPLATES[kind], fields)


def human(text: str, prompt_id: str = "p1") -> dict:
    return entry("human", text=text, prompt_id=prompt_id)


def said(text: str) -> dict:
    return entry("assistant", text=text)


def tool(name: str, tool_input: dict, body, is_error: bool = False) -> list:
    use_id = str(uuid.uuid4())
    content = body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)
    return [entry("tool_use", use_id=use_id, name=name, input=tool_input),
            entry("tool_result", use_id=use_id, body=content, is_error=is_error)]


def write_rule(rid: str, status: str = "committed") -> list:
    mutation = {"scope": "profile", "type_fields": {"rule_ref": rid, "constraint": True}, "content": RULE}
    return tool(MUTATE, {"scope": "profile", "mutation": mutation}, {"status": status, "record_id": RECORD})


def full(fingerprint: str) -> dict:
    return entry("hook_context", text=f"whimwren-rules:{fingerprint}\n- 规矩全文（测试内容）")


def at(moment: str, entries: list) -> list:
    return [{**one, "timestamp": moment} for one in entries]


class Harness(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name) / "home"
        self.data = Path(self.tmp.name) / "plugin-data"
        self.home.mkdir()
        self.env = {key: value for key, value in os.environ.items()
                    if not key.startswith(("WHIMWREN_RULES", "CLAUDE_")) and key != "WHIMWREN_CAPTURE_GUARD"}
        self.env.update(HOME=str(self.home), USERPROFILE=str(self.home), TMPDIR=self.tmp.name,
                        TEMP=self.tmp.name, TMP=self.tmp.name, CLAUDE_PLUGIN_DATA=str(self.data),
                        # DeliveryTest turns it on: elsewhere no rules are fetched, so Stop would report that.
                        WHIMWREN_RULES_DELIVERY="off")

    def transcript(self, session: str) -> Path:
        return self.home / ".claude" / "projects" / "demo" / f"{session}.jsonl"

    def log(self, session: str, entries: list, subagent: str = "") -> None:
        path = self.transcript(session)
        if subagent:
            path = path.with_suffix("") / "subagents" / f"agent-{subagent}.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as handle:
            handle.writelines(json.dumps(item, ensure_ascii=False) + "\n" for item in entries)

    def run_script(self, script: Path, stdin: str, *args: str, env: dict | None = None):
        return subprocess.run([sys.executable, str(script), *args], input=stdin, encoding="utf-8",
                              capture_output=True, env=env or self.env)

    def hook(self, event: str, session: str, env: dict | None = None, **fields) -> str:
        """Run whimwren_rules.py for one event and return its output."""
        payload = {"hook_event_name": event, "session_id": session,
                   "transcript_path": str(self.transcript(session)), **fields}
        proc = self.run_script(RULES, json.dumps(payload, ensure_ascii=False), env=env)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return proc.stdout

    def prompt(self, session: str, text: str, prompt_id: str = "p1", **kwargs) -> str:
        out = self.hook("UserPromptSubmit", session, prompt=text, prompt_id=prompt_id, **kwargs)
        return json.loads(out)["hookSpecificOutput"]["additionalContext"] if out else ""

    def stop(self, session: str, last: str = "", env: dict | None = None, active: bool = False):
        payload = {"hook_event_name": "Stop", "session_id": session, "stop_hook_active": active,
                   "transcript_path": str(self.transcript(session)), "last_assistant_message": last}
        return self.run_script(GUARD, json.dumps(payload, ensure_ascii=False), env=env)

    def write_tool(self, session: str, path: Path, content: str) -> dict:
        out = self.hook("PreToolUse", session, tool_name="Write",
                        tool_input={"file_path": str(path), "content": content})
        return json.loads(out)["hookSpecificOutput"] if out else {}

    def kept(self) -> list:
        return sorted((self.data / "rules").glob("*.txt"))

    def keep(self, session: str, text: str = RULE, prompt_id: str = "p1") -> str:
        """The Owner types a rule: the hook keeps it, then the Host logs the message."""
        before = set(self.kept())
        self.prompt(session, text, prompt_id)
        self.log(session, [human(text, prompt_id), said("好的")])
        (new,) = set(self.kept()) - before
        return new.stem

    def memory_file(self) -> Path:
        return self.home / ".claude" / "projects" / "demo" / "memory" / "rule.md"


class ScreeningTest(Harness):
    def test_rule_words_are_kept_and_prompted(self):
        for index, text in enumerate((RULE, "以后回复都用中文", "别再自动推送了",
                                      "From now on run the linter first", "Always ask before deleting.")):
            with self.subTest(text=text):
                context = self.prompt(f"pos{index}", text)
                self.assertIn("像是长期规矩", context)
                self.assertNotIn("whimwren-rules:", context)

    def test_ordinary_requests_are_not_kept(self):
        for text in ("帮我看看这个报错", "这个以后再说", "never mind, just run it", "Read the file and fix the bug"):
            with self.subTest(text=text):
                self.assertEqual(self.prompt("neg", text), "")
        self.assertEqual(self.kept(), [])

    def test_02_one_time_request_is_not_kept(self):
        self.assertEqual(self.prompt("s", "这次先别推"), "")
        self.assertEqual(self.kept(), [])

    def test_06_pasted_scheduled_notification_and_peer_text_is_not_kept(self):
        for index, text in enumerate((
                f'看看这段\n<pasted_content id="1">\n{RULE}\n</pasted_content id="1">',
                f"<system-reminder>{RULE}</system-reminder>",
                f"<task-notification><summary>{RULE}</summary></task-notification>",
                f'<agent-message from="x">{RULE}</agent-message>',
                f'<cross-session-message from="x">{RULE}</cross-session-message>',
                f"<scheduled-task name=\"n\">{RULE}</scheduled-task>",
                f"[SCHEDULED TASK] {RULE}",
                f"Another Claude session sent a message: {RULE}")):
            with self.subTest(text=text):
                self.assertNotIn("像是长期规矩", self.prompt(f"s{index}", text))
        self.assertEqual(self.kept(), [])

    def test_06_kept_text_the_owner_did_not_type_is_dropped(self):
        for index, kind in enumerate(("peer", "notification")):
            with self.subTest(kind=kind):
                session = f"s{index}"
                self.prompt(session, RULE)
                self.log(session, [entry(kind, text=RULE, prompt_id="p1"), said("收到")])
                self.assertEqual(self.stop(session).returncode, 0)
                self.assertEqual(self.kept(), [])

    def test_retention_is_one_plain_text_file_with_origin(self):
        rid = self.keep("origin-session")
        uuid.UUID(rid)
        text = self.kept()[0].read_text(encoding="utf-8")
        for part in (RULE, "session: origin-session", "prompt_id: p1", "time: ", "+08:00"):
            self.assertIn(part, text)

    def test_secrets_are_neither_kept_nor_prompted(self):
        # Obviously fake values, assembled here so that no scanner reads them as real.
        for index, secret in enumerate(("sk-" + "x" * 24, "ghp_" + "0" * 30, "口令是 " + "abc123xyz",
                                        "password=" + "not-a-real-one")):
            with self.subTest(secret=index):
                self.assertEqual(self.prompt(f"s{index}", f"以后都用 {secret} 登录"), "")
        self.assertEqual(self.kept(), [])

    def test_words_containing_a_key_prefix_are_still_kept(self):
        texts = ("以后 task-orchestrator-config 改动都要先评审", "记住 desk-handover-checklist-v2 每次都过",
                 "每次都看 disk-usage-report-generator", "以后 risk-assessment-template-v3 要填")
        for index, text in enumerate(texts):
            with self.subTest(text=text):
                self.assertIn("像是长期规矩", self.prompt(f"s{index}", text))

    def test_prefixed_keys_right_after_chinese_are_still_secrets(self):
        for index, secret in enumerate(("sk-" + "x" * 24, "AKIA" + "0" * 16, "sbp_" + "a" * 24)):
            with self.subTest(secret=index):
                self.assertEqual(self.prompt(f"s{index}", f"以后都用{secret}登录"), "")
        self.assertEqual(self.kept(), [])

    def test_spaced_and_bare_key_names_are_secrets(self):
        value = "Abc12345" + "xyz"
        for index, text in enumerate((f"API key: {value.lower()}", f"密码 {value}", f"密钥改成 {value}",
                                      f"口令{value}", f"密钥是 {value}", f"密码改成了 {value}",
                                      "登录密码 " + "P@ssw0rd" + "2026")):
            with self.subTest(case=index):
                self.assertEqual(self.prompt(f"s{index}", f"记住，{text}"), "")
        self.assertEqual(self.kept(), [])

    def test_sentences_about_passwords_are_still_kept(self):
        for index, text in enumerate(("密码规则以后都要写进文档", "以后密钥轮换都要记进日志",
                                      "以后口令用 SHA-256 存", "记住 API key 不要写进代码")):
            with self.subTest(text=text):
                self.assertIn("像是长期规矩", self.prompt(f"s{index}", text))

    def test_dates_names_and_record_ids_after_a_key_word_are_still_kept(self):
        for index, text in enumerate(("以后密钥2026-12-30前必须轮换，记住了", "记住钥匙 595898a5 到期前要先续",
                                      "以后密钥PBKDF2-SHA256派生", "以后令牌OAuth2.0一律走设备码",
                                      "以后密钥ed25519-sk一律优先", "以后口令sha256.txt不要提交",
                                      "以后密钥改为12-30-2026到期就换", "以后密钥scripts/rotate2.ps1来换",
                                      "以后令牌e87b0296那条决定照办", "以后密钥1Password-only")):
            with self.subTest(text=text):
                self.assertIn("像是长期规矩", self.prompt(f"s{index}", text))


class SuspectedSecretTest(Harness):
    """A value that only looks like a password is masked; the rule around it is kept."""

    MASK = "[已隐去]"
    # Obviously fake values, assembled here so that no scanner reads them as real.
    VALUE = "Abc12345" + "xyz"

    def assert_masked(self, session: str, text: str, *values: str) -> None:
        before = set(self.kept())
        context = self.prompt(session, text)
        self.assertIn("像是长期规矩", context)
        self.assertIn("像密码的内容已隐去", context)
        (new,) = set(self.kept()) - before
        stored = new.read_text(encoding="utf-8")
        self.assertIn(self.MASK, stored)
        for value in values:
            self.assertNotIn(value, stored)
            self.assertNotIn(value, context)

    def test_forms_the_narrow_pattern_misses_are_masked(self):
        value = self.VALUE
        symbols, dotted = "Kj8#mQ-" + "2vLp9x", "Abc123." + "xyz789"
        plain, digits = "abcdef" + "1234567890", "1234" + "5678"
        for index, (text, secret) in enumerate((
                (f"密码 {value}.", value), (f"密码 {value}-", value), (f"密码 {value}:记住", value),
                (f"密码 {symbols}", symbols), (f"密码 {dotted}", dotted), (f"密码改成{value}/", value),
                (f"密码就是 {value}", value), (f"密码用 {value}", value), (f"password {value}", value),
                (f"API key {plain}", plain), (f"密钥如下\n{value}", value), (f"密码就是 {digits}", digits),
                (f"密码改成了/就是/用 {value}", value), (f"密码改成新的 {value}", value))):
            with self.subTest(case=index):
                self.assert_masked(f"s{index}", f"记住，{text}", secret)

    def test_every_value_is_masked_and_the_other_words_stay(self):
        other = "Xyz98765" + "abc"
        self.assert_masked("s", f"记住，密码从 {self.VALUE} 改成 {other}，备用口令 {other}.", self.VALUE, other)
        text = self.kept()[0].read_text(encoding="utf-8")
        self.assertIn(f"记住，密码从 {self.MASK} 改成 {self.MASK}，备用口令 {self.MASK}", text)

    def test_things_that_are_clearly_not_values_stay_as_typed(self):
        for index, text in enumerate((
                "以后密钥AES256GCM加密", "以后密钥改为AES256GCM", "以后密钥2026-12-30前必须轮换，记住了",
                "记住钥匙 595898a5 到期前要先续", "以后密钥PBKDF2-SHA256派生", "以后令牌OAuth2.0一律走设备码",
                "以后密钥ed25519-sk一律优先", "以后口令sha256.txt不要提交", "以后密钥改为12-30-2026到期就换",
                "以后密钥scripts/rotate2.ps1来换", "以后令牌e87b0296那条决定照办", "以后密钥1Password-only",
                "以后密钥如下 RSA-4096", "以后 token 放在 ~/.config/app2/")):
            with self.subTest(text=text):
                before = set(self.kept())
                context = self.prompt(f"s{index}", text)
                self.assertNotIn("已隐去", context)
                (new,) = set(self.kept()) - before
                self.assertTrue(new.read_text(encoding="utf-8").endswith("\n\n" + text))

    def test_weak_old_values_do_not_end_the_chain(self):
        value, digits = self.VALUE, "1234" + "56"
        word, other = "old" + "pass", "new" + "pass"
        for index, (text, secrets) in enumerate((
                (f"密码从 {digits} 改成 {value}", (digits, value)), (f"密码由 {word} 改为 {value}", (word, value)),
                (f"密码 {digits} 改成 {value}", (value,)), (f"密码从 {word} 换成 {other}", (word, other)),
                (f"password from {word} to {other}", (word, other)))):
            with self.subTest(case=index):
                self.assert_masked(f"s{index}", f"记住，{text}", *secrets)

    def test_the_second_value_takes_every_change_word(self):
        old, value = "Xyz98765" + "abc", self.VALUE
        for index, link in enumerate(("改成新的", "换为", "->", "设为", "设成", "到", "变成", "→", "为")):
            with self.subTest(link=link):
                self.assert_masked(f"s{index}", f"记住，密码从 {old} {link} {value}", old, value)

    def test_common_ways_of_writing_it_are_masked(self):
        value = self.VALUE
        texts = [f"**密码**：{value}", f"**password**: {value}", f"| 密码 | {value} |", f"密码；{value}",
                 f"密钥如下\n```bash\n{value}\n```", f"密钥如下\n1. {value}", f"passcode {value}",
                 f"secretKey {value}", f"secret_key {value}", f"accessKey {value}"]
        texts += [f"密码{link} {value}" for link in ("统一用", "一律用", "就用", "改用", "还是", "默认", "固定为")]
        for index, text in enumerate(texts):
            with self.subTest(case=index):
                self.assert_masked(f"s{index}", f"记住，{text}", value)

    def test_times_ids_and_algorithm_versions_stay_as_typed(self):
        for index, text in enumerate((
                "以后 token 从 2026-12-30 起失效", "以后 token 从 2026-12-30T00:00 起失效",
                f"以后 token 用 {RECORD}", "以后密钥用 ML-KEM-768", "以后密钥用 ssh-ed25519",
                "以后 token v2.10.3-rc1 不再支持")):
            with self.subTest(text=text):
                before = set(self.kept())
                self.assertNotIn("已隐去", self.prompt(f"s{index}", text))
                (new,) = set(self.kept()) - before
                self.assertTrue(new.read_text(encoding="utf-8").endswith("\n\n" + text))

    def test_the_words_around_a_change_stay_as_typed(self):
        rules, old, new, mask = load_rules(), "Xyz98765" + "abc", self.VALUE, self.MASK
        tail = "\n## Deploy\n- run make build before every push"
        for index, (text, expected) in enumerate((
                ("From now on copy secrets from env to vault for all services", None),
                (f"From now on change the password from {old} to {new} and always run the tests before pushing",
                 f"From now on change the password from {mask} to {mask} and always run the tests before pushing"),
                (f"记住，密码从 {old} 改成 {new}，Redis 和 MySQL 都要更新",
                 f"记住，密码从 {mask} 改成 {mask}，Redis 和 MySQL 都要更新"),
                ("记住，密钥由 Alice 为 CI 签发", None),
                ("password from " + "1234" + "56" + f" to {new}" + tail, f"password from {mask} to {mask}" + tail))):
            with self.subTest(case=index):
                self.assertEqual(rules.mask(text), text if expected is None else expected)

    def test_a_code_block_after_another_line_still_masks_its_value(self):
        value = self.VALUE
        for index, text in enumerate((
                f"- 把密码改成：\n- 说明项\n```text\n{value}\n```",
                f"密码是：\n说明行\n```text\n{value}\n```",
                f"密码在下面\n```text\n{value}\n```")):
            with self.subTest(case=index):
                self.assert_masked(f"s{index}", f"记住，{text}", value)

    def test_a_change_whose_new_value_starts_with_a_key_word_still_masks_the_old(self):
        rules, old, mask = load_rules(), "Xyz98765" + "abc", self.MASK
        for index, (text, expected) in enumerate((
                (f"把密码从 {old} 改成 password", f"把密码从 {mask} 改成 {mask}"),
                (f"记住，密码从 {old} 改成 password2026", f"记住，密码从 {mask} 改成 {mask}"))):
            with self.subTest(case=index):
                self.assertEqual(rules.mask(text), expected)

    def test_a_strong_value_is_masked_however_the_sentence_is_worded(self):
        rules, value = load_rules(), self.VALUE
        links = ("设置为", "设置成", "修改成", "更换成", "更新成", "替换成", "重置为", "定为", "现在是", "现在改成",
                 "已改为", "已经改成", "应该是", "以后用", "叫", "填", "写", "输入", "要用", "先用", "暂时用", "是这个",
                 "改成了一个新的：")
        texts = [f"密码{link} {value}" for link in links]
        texts += [f"token 设置为 {value}", f"把密码设置为 {value}", f"数据库密码现在是 {value}",
                  f"password should be {value}", f"password was changed to {value}",
                  f"the new password is now {value}", f"{value} 是数据库密码", f"{value} is the db password"]
        for index, text in enumerate(texts):
            with self.subTest(case=index):
                masked = rules.mask(f"记住，{text}")
                self.assertIn(self.MASK, masked)
                self.assertNotIn(value, masked)

    def test_old_and_new_values_are_both_masked_without_a_link_list(self):
        rules, old, new, digits = load_rules(), "Xyz98765" + "abc", self.VALUE, "1234" + "56"
        word, other = "old" + "pass", "new" + "pass"
        for index, (text, secrets) in enumerate((
                (f"密码原来是 {old}，现在改成 {new}", (old, new)), (f"密码之前是 {digits}，现在是 {new}", (digits, new)),
                (f"密码由之前的 {old} 改为 {new}", (old, new)), (f"密码从原先的 {old} 改为 {new}", (old, new)),
                (f"密码原来是 {word}，现在改成 {other}", (word, other)), (f"密码从旧的 {word} 改为 {other}", (word, other)))):
            with self.subTest(case=index):
                masked = rules.mask(f"记住，{text}")
                for secret in secrets:
                    self.assertNotIn(secret, masked)

    def test_a_weak_value_is_masked_when_the_words_before_it_announce_it(self):
        rules, word = load_rules(), "qwer" + "tyui"
        for index, text in enumerate((
                f"密码设置为 {word}", f"密码现在是 {word}", f"密码已经改成 {word}", f"密码以后用 {word}",
                f"密码叫 {word}", f"密码填 {word}", f"password should be {word}",
                f"password was changed to {word}", f"the new password is now {word}")):
            with self.subTest(case=index):
                self.assertNotIn(word, rules.mask(f"记住，{text}"))

    def test_the_reported_wording_keeps_no_value_through_the_hook(self):
        for index, link in enumerate(("设置为", "现在是")):
            with self.subTest(link=link):
                self.assert_masked(f"s{index}", f"以后数据库密码{link} {self.VALUE} ，记住了", self.VALUE)

    def test_a_weak_value_is_masked_in_the_other_everyday_forms(self):
        rules, word = load_rules(), "hunter" + "xy"
        for index, text in enumerate((
                f"密码写 {word}", f"密码输入 {word}", f"password is still {word}", f"密码 {word}",
                f"新密码 {word}，记住了", f"以后密码一律 {word}。", f"密钥都 {word}", f"{word} 是数据库密码",
                f"{word} is the db password")):
            with self.subTest(case=index):
                masked = rules.mask(f"记住，{text}")
                self.assertIn(self.MASK, masked)
                self.assertNotIn(word, masked)

    def test_a_password_shaped_like_a_name_is_masked_unless_it_follows_use(self):
        rules, word = load_rules(), "Sun" + "shine"
        for index, text in enumerate((
                f"密码是 {word}", f"密码：{word}", f"密码={word}", f"密码设置为 {word}", f"密码改成 {word}",
                f"密码叫 {word}", f"密码填 {word}", f"密码写 {word}", f"密码输入 {word}", f"密码 → {word}",
                f"密码 {word}。", f"新密码 {word}，记住了", f"{word} 是数据库密码", f"the password is {word}",
                f"password was changed to {word}")):
            with self.subTest(case=index):
                masked = rules.mask(f"记住，{text}")
                self.assertIn(self.MASK, masked)
                self.assertNotIn(word, masked)

    def test_an_english_order_to_change_the_password_masks_the_weak_value(self):
        rules, word = load_rules(), "qwer" + "tyui"
        for index, text in enumerate((
                f"change the password to {word}", f"always set the db password to {word}", f"reset the password to {word}",
                f"update the password to {word}", f"I changed the password to {word}",
                f"please set the admin password to {word} from now on")):
            with self.subTest(case=index):
                masked = rules.mask(f"From now on {text}")
                self.assertIn(self.MASK, masked)
                self.assertNotIn(word, masked)
        self.assert_masked("order", f"From now on always set the db password to {word}", word)

    def test_a_value_outside_the_sentence_with_the_key_word_is_masked(self):
        rules, value, word = load_rules(), self.VALUE, "qwer" + "tyui"
        for index, text in enumerate((
                f"数据库账号密码如下：\nadmin\n{value}", f"账号密码：\nroot\n{value}\n记住了",
                f"账号密码如下：\n\nroot\n{value}", f"账号密码如下：\nadmin\n{word}",
                f"以后数据库密码换了。现在是 {value}", f"密码换了！新的 {value}", f"密码换了，记一下\n{value}",
                f"这是新密码，记住\n{value}", f"The password changed. It is {value} now")):
            with self.subTest(case=index):
                masked = rules.mask(text)
                self.assertIn(self.MASK, masked)
                self.assertNotIn(value, masked)
                self.assertNotIn(word, masked)
        self.assert_masked("lines", f"以后测试机账号密码如下：\nroot\n{value}", value)
        for index, text in enumerate((
                "- 密码放 Bitwarden\n- 分支叫 feature2login", "密码不要外传\n\n分支叫 feature2login",
                "密码不要外传\n## 分支 feature2login")):
            with self.subTest(unrelated=index):
                self.assertEqual(rules.mask(text), text)

    def test_more_everyday_forms_of_a_weak_value_are_masked(self):
        rules, word = load_rules(), "qwer" + "tyui"
        for index, text in enumerate((
                f"密码改 {word}", f"密码换 {word}", f"密码设 {word}", f"密码定 {word}", f"密码改回 {word}",
                f"密码固定 {word}", f"密码默认 {word}", f"密码 {word} 别忘了", f"密码就 {word} 吧",
                f"用 {word} 当密码", f"use {word} as the password", '{"password":"' + word + '"}',
                f"连接时加 --password {word}")):
            with self.subTest(case=index):
                masked = rules.mask(f"记住，{text}")
                self.assertIn(self.MASK, masked)
                self.assertNotIn(word, masked)

    def test_a_change_to_tokens_themselves_keeps_its_words(self):
        rules = load_rules()
        for text in ("登录改版：从 session 改为 token 鉴权", "从现在起把认证从 cookie 换成 JWT token"):
            with self.subTest(text=text):
                self.assertEqual(rules.mask(text), text)

    def test_many_changes_in_one_sentence_stay_fast(self):
        self.assertIn("password", load_rules().mask("password " + "from a to b " * 40000))

    def test_names_and_past_participles_are_not_weak_values(self):
        rules = load_rules()
        for index, text in enumerate((
                "以后令牌统一用 Bearer 方式传", "密码统一用 Bitwarden 保存", "tokens should be rotated monthly",
                "令牌默认为 disabled", "the secret is stored in AWS Secrets Manager")):
            with self.subTest(case=index):
                self.assertEqual(rules.mask(text), text)
        masked = rules.mask("记住，密码从 Monday 改成 Tuesday")
        self.assertEqual(masked, f"记住，密码从 {self.MASK} 改成 {self.MASK}")

    # 200,000 characters take under a second when the work is linear. No time limit here: the test entry bounds
    # the whole command, which a quadratic pattern on this input runs past.
    def test_the_key_screen_stays_fast_on_long_input(self):
        rules = load_rules()
        for text in ("密码" + " " * 200000, "a_" * 100000, "a." * 100000):
            self.assertIsNone(rules.SECRETS.search(text))

    def test_masking_stays_fast_on_long_input(self):
        rules = load_rules()
        for text in ("pwd=" * 50000, "token/" * 33000):
            self.assertIn(self.MASK, rules.mask(text))
        for text in ("密码" + "`" * 200000, "密码" + "-" * 200000 + " "):
            rules.mask(text)

    def test_the_masked_quote_still_matches_the_transcript(self):
        text = f"记住，password {self.VALUE} 只给部署用"
        rid = self.keep("origin", text)
        proc = self.run_script(RULES, "", "verify", rid, "--data", str(self.data))
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertNotIn(self.VALUE, proc.stdout)
        stop = self.stop("origin")
        self.assertIn(rid, stop.stderr)
        self.assertNotIn(self.VALUE, stop.stderr + stop.stdout)
        context = self.prompt("next", "继续")
        self.assertIn("来源已核对为 human", context)
        self.assertIn("像密码的内容已隐去", context)
        self.assertNotIn(self.VALUE, context)
        # A quote the agent passes with the value in it is compared the same way.
        proc = self.run_script(RULES, "", "verify", "--session", "origin", "--quote", text)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)

    def test_offline_memory_write_is_noted_without_the_value(self):
        out = self.hook("PreToolUse", "s", tool_name="Write",
                        tool_input={"file_path": str(self.memory_file()), "content": f"部署 password {self.VALUE}"})
        self.assertIn("待补", out)
        self.assertNotIn(self.VALUE, out)
        (noted,) = self.kept()
        stored = noted.read_text(encoding="utf-8")
        self.assertIn(self.MASK, stored)
        self.assertNotIn(self.VALUE, stored)
        stop = self.stop("s")
        self.assertNotIn(self.VALUE, stop.stderr + stop.stdout)

    def test_refused_memory_write_does_not_repeat_the_value(self):
        self.log("s", [human("开始")] + tool(SEARCH, {"query": "x"}, {"records": []}))
        decision = self.write_tool("s", self.memory_file(), f"部署 password {self.VALUE}")
        self.assertEqual(decision.get("permissionDecision"), "deny")
        self.assertNotIn(self.VALUE, json.dumps(decision, ensure_ascii=False))

    def test_a_failing_recognition_keeps_nothing_and_says_so(self):
        rules = load_rules()
        text = f"记住，password {self.VALUE}"
        payload = {"session_id": "s", "prompt": text, "prompt_id": "p1",
                   "transcript_path": str(self.transcript("s"))}
        with mock.patch.object(rules, "mask", side_effect=RuntimeError(text), create=True), \
                mock.patch.object(rules.tempfile, "gettempdir", lambda: self.tmp.name), \
                mock.patch.dict(os.environ, {"CLAUDE_PLUGIN_DATA": str(self.data),
                                             "WHIMWREN_RULES_DELIVERY": "off"}):
            said_so = json.dumps(rules.on_prompt(payload), ensure_ascii=False)
        self.assertIn("没有留存", said_so)
        self.assertNotIn(self.VALUE, said_so)
        self.assertEqual(self.kept(), [])


class SettleTest(Harness):
    def test_committed_receipt_with_the_retention_id_settles(self):
        rid = self.keep("s")
        self.log("s", write_rule(rid))
        proc = self.stop("s")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(self.kept(), [])

    def test_one_off_mark_in_the_last_reply_settles(self):
        rid = self.keep("s")
        self.assertEqual(self.stop("s", f"[whimwren-rule {rid} 一次性：只管这一次部署]").returncode, 0)
        self.assertEqual(self.kept(), [])

    def test_05_refused_write_keeps_the_retention(self):
        rid = self.keep("s")
        self.log("s", write_rule(rid, "rejected") + tool(MUTATE, {"rule_ref": rid}, "denied by the user", True))
        proc = self.stop("s")
        self.assertIn(rid, proc.stderr)
        self.assertEqual(len(self.kept()), 1)

    def test_09_existing_rule_mark_needs_the_record_read_in_the_session(self):
        rid = self.keep("s")
        mark = f"[whimwren-rule {rid} 已有：{RECORD}]"
        self.assertIn(rid, self.stop("s", mark).stderr)
        self.assertEqual(len(self.kept()), 1)
        self.log("s", tool(SEARCH, {"query": "备份"}, {"records": [{"id": RECORD}]}) + [said(mark)])
        self.assertEqual(self.stop("s").returncode, 0)
        self.assertEqual(self.kept(), [])

    def test_10_templates_and_marks_in_read_files_do_not_settle(self):
        rid = self.keep("s")
        mark = f"[whimwren-rule {rid} 一次性：不用记]"
        self.log("s", tool("Read", {"file_path": "notes.md"}, mark)
                 + [human(mark, "p2"), said(f"格式是 [whimwren-rule {rid} 一次性：<理由>]"),
                    said(f"```\n{mark}\n```"), said(f"> {mark}")])
        self.assertIn(rid, self.stop("s").stderr)
        self.assertEqual(len(self.kept()), 1)

    def test_22_missed_save_blocks_once_then_ends_normally(self):
        rid = self.keep("s")
        first = self.stop("s")
        self.assertEqual(first.returncode, 2)
        self.assertIn(rid, first.stderr)
        second = self.stop("s")
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(len(self.kept()), 1, "still owed to the next session")

    def test_04_two_sessions_backfill_one_record_and_both_settle(self):
        rid = self.keep("origin")
        for session in ("a", "b"):
            context = self.prompt(session, "继续")
            self.assertIn(rid, context)
            self.assertIn("来源已核对为 human", context)
            self.log(session, [human("继续"), said("先回查")])
        self.log("a", write_rule(rid))
        self.assertEqual(self.stop("a").returncode, 0)
        # The second session finds the record the first one wrote.
        self.assertEqual(self.stop("b").returncode, 0)
        self.assertEqual(self.kept(), [])

    def test_unverifiable_source_is_listed_not_written(self):
        self.prompt("gone", RULE)
        context = self.prompt("next", "继续")
        self.assertIn("来源核不到", context)
        self.assertIn("不要补写", context)
        self.assertEqual(len(self.kept()), 1)

    def test_next_session_first_settles_what_the_handling_session_did(self):
        rid = self.keep("origin")
        self.prompt("a", "继续")
        self.log("a", [human("继续")] + write_rule(rid))
        self.assertNotIn(rid, self.prompt("b", "继续"))
        self.assertEqual(self.kept(), [])

    def test_entry_without_origin_is_kept_as_unverifiable(self):
        self.prompt("s", RULE)
        bare = human(RULE)
        del bare["origin"]
        self.log("s", [bare, said("好的")])
        self.stop("s")
        self.assertEqual(len(self.kept()), 1, "not dropped")
        self.assertIn("来源核不到", self.prompt("next", "继续"))

    def test_verified_quotes_are_listed_before_unverifiable_ones(self):
        self.prompt("gone", "以后日志都写中文")
        (lost,) = self.kept()
        verified = self.keep("origin", prompt_id="p2")
        context = self.prompt("next", "继续")
        self.assertLess(context.index(verified), context.index(lost.stem))

    def test_stop_that_is_already_continuing_is_not_blocked_again_for_rules(self):
        rid = self.keep("s")
        proc = self.stop("s", active=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn(rid, self.stop("s").stderr, "still reported by a fresh stop")

    def test_stop_that_is_already_continuing_still_settles(self):
        rid = self.keep("s")
        self.assertEqual(self.stop("s", f"[whimwren-rule {rid} 一次性：只这次]", active=True).returncode, 0)
        self.assertEqual(self.kept(), [])

    def test_10_mark_shown_in_inline_code_does_not_settle(self):
        rid = self.keep("s")
        reply = f"写法是 `[whimwren-rule {rid} 一次性：理由]`，这条还没处理"
        self.assertIn(rid, self.stop("s", reply).stderr)
        self.assertEqual(len(self.kept()), 1)

    def test_mark_beside_inline_code_still_settles(self):
        rid = self.keep("s")
        self.stop("s", f"`a` [whimwren-rule {rid} 一次性：只跑一次 `make`] `b`")
        self.assertEqual(self.kept(), [])

    def test_verify_command_reads_the_origin_transcript(self):
        rid = self.keep("s")

        def verify(*args):
            return self.run_script(RULES, "", "verify", *args, "--data", str(self.data)).stdout.split("：")[0]

        self.assertEqual(verify(rid), "human")
        self.assertEqual(verify("--session", "s", "--quote", "先备份数据库"), "human")
        self.assertEqual(verify("--session", "s", "--quote", "从来没说过的话"), "unknown")
        self.log("s", [entry("peer", text="部署完把日志发给我")])
        self.assertEqual(verify("--session", "s", "--quote", "部署完把日志发给我"), "not_human")


class DeliveryTest(Harness):
    MISSING = "whimwren_rules_brief 强制取全文"

    def setUp(self) -> None:
        super().setUp()
        del self.env["WHIMWREN_RULES_DELIVERY"]

    def test_11_after_compaction_the_next_message_asks_for_a_forced_fetch(self):
        self.log("s", [full("aaaa1111"), human("开始"), said("好")])
        self.assertNotIn(self.MISSING, self.prompt("s", "继续"))
        self.log("s", [entry("compact_boundary"), entry("compact_summary", text="摘要 whimwren-rules:aaaa1111"),
                       said("接着做")])
        self.assertIn(self.MISSING, self.prompt("s", "继续"))
        self.assertNotIn(self.MISSING, self.prompt("s", "再继续"), "one reminder per absence")
        # A forced fetch that returns the text clears it; a later compaction starts over.
        self.log("s", tool(BRIEF, {"force": True}, {"hookSpecificOutput": {
            "hookEventName": "PostCompact", "additionalContext": "whimwren-rules:aaaa1111\n- 全文"}}))
        self.assertNotIn(self.MISSING, self.prompt("s", "继续"))
        self.log("s", [entry("compact_boundary"), said("又压缩了")])
        self.assertIn(self.MISSING, self.prompt("s", "继续"))

    def test_11_text_fetched_during_compaction_is_logged_before_its_boundary(self):
        self.log("s", [full("aaaa1111"), human("开始"), said("好")])
        self.log("s", [full("aaaa1111"), entry("compact_boundary"), entry("compact_summary", text="摘要"), said("接着做")])
        self.assertNotIn(self.MISSING, self.prompt("s", "继续"))
        # The same text added for a message, not by SessionStart, was compacted away with it.
        lost = full("aaaa1111")
        lost["attachment"].update(hookName="UserPromptSubmit", hookEvent="UserPromptSubmit")
        self.log("s", [human("再来"), lost, entry("compact_boundary"), said("接着做")])
        self.assertIn(self.MISSING, self.prompt("s", "继续"))

    def test_11_cleared_session_without_the_text_is_asked(self):
        self.log("cleared", [human("开始"), said("好")])
        self.assertIn(self.MISSING, self.prompt("cleared", "继续"))

    def test_10_fingerprint_read_from_a_file_is_not_a_delivery(self):
        self.log("s", [human("开始")] + tool("Read", {"file_path": "x"}, "whimwren-rules:aaaa1111\n- 全文"))
        self.assertIn(self.MISSING, self.prompt("s", "继续"))

    def test_14_changed_rules_whose_return_was_lost_are_caught_at_stop(self):
        self.prompt("s", "开始")
        self.log("s", [full("aaaa1111"), human("开始"), said("好")])
        self.assertEqual(self.stop("s").returncode, 0)
        self.log("s", [entry("hook_context", text="whimwren-rules:bbbb2222 未变")])
        proc = self.stop("s")
        self.assertEqual(proc.returncode, 2)
        self.assertIn(self.MISSING, proc.stderr)
        self.assertEqual(self.stop("s").returncode, 0)

    def test_16_first_fetch_not_delivered_is_caught_on_the_second_message(self):
        self.assertNotIn(self.MISSING, self.prompt("s", "开始"), "not checked on the first message")
        self.log("s", [human("开始"), said("好")])
        self.assertIn(self.MISSING, self.prompt("s", "继续"))
        self.assertEqual(self.stop("s").returncode, 0, "the same absence is reported once")

    def test_16_single_message_session_is_caught_at_stop(self):
        self.prompt("s", "开始")
        self.log("s", [human("开始"), said("好")])
        self.assertIn(self.MISSING, self.stop("s").stderr)

    def test_stop_does_not_check_delivery_where_the_prompt_hook_is_not_wired(self):
        self.log("s", [human("开始"), said("好")])
        self.assertEqual(self.stop("s").returncode, 0)


class LongSessionTest(Harness):
    """Only the end of a long transcript is read; what was not read is not guessed."""
    LIMIT = 20000

    def setUp(self) -> None:
        super().setUp()
        self.env["WHIMWREN_TRANSCRIPT_TAIL_BYTES"] = str(self.LIMIT)

    def pad(self, session: str, subagent: str = "") -> None:
        self.log(session, [said("x" * 1000) for _ in range(self.LIMIT // 1000 + 2)], subagent)

    def test_20_local_memory_only_is_blocked(self):
        self.pad("s")
        self.log("s", [human("开始")] + tool(SEARCH, {"query": "x"}, {"records": []}))
        self.assertGreater(self.transcript("s").stat().st_size, self.LIMIT)
        self.assertEqual(self.write_tool("s", self.memory_file(), RULE).get("permissionDecision"), "deny")

    def test_delivery_is_judged_only_from_what_was_read(self):
        del self.env["WHIMWREN_RULES_DELIVERY"]
        missing = DeliveryTest.MISSING
        self.log("early", [full("aaaa1111"), human("开始")])
        self.pad("early")
        self.assertNotIn(missing, self.prompt("early", "继续"), "the text may be in the part not read")
        self.pad("s")
        self.log("s", [entry("compact_boundary"), said("接着做")])
        self.assertIn(missing, self.prompt("s", "继续"))
        # The part that is read moves on, and the same boundary is now nearer its start.
        self.log("s", [said("x" * 1000) for _ in range(5)])
        self.assertNotIn(missing, self.prompt("s", "再继续"), "the same absence is reported once as the session grows")
        self.log("s", [full("aaaa1111")])
        self.assertNotIn(missing, self.prompt("s", "继续"))

    def test_kept_rule_is_not_dropped_when_its_message_was_not_read(self):
        rid = self.keep("s")
        self.pad("s")
        self.log("s", [human(f"看看这段\n<pasted_content id=\"1\">\n{RULE}\n</pasted_content id=\"1\">", "p1")])
        self.stop("s")
        self.assertEqual([path.stem for path in self.kept()], [rid])

    def test_pasted_text_that_was_read_is_still_dropped(self):
        self.pad("s")
        self.prompt("s", RULE, "p2")
        self.assertEqual(len(self.kept()), 1)
        self.log("s", [human("上一条", "p1"), said("好"), human(
            f"看看这段\n<pasted_content id=\"1\">\n{RULE}\n</pasted_content id=\"1\">", "p2"), said("好")])
        self.stop("s")
        self.assertEqual(self.kept(), [])

    def test_receipt_in_a_long_subagent_transcript_settles(self):
        rid = self.keep("s")
        self.pad("s", "a1")
        self.log("s", write_rule(rid), "a1")
        self.stop("s")
        self.assertEqual(self.kept(), [])

    def test_kept_rule_without_a_message_id_is_not_dropped_when_its_message_was_not_read(self):
        pasted = f"看看这段\n<pasted_content id=\"1\">\n{RULE}\n</pasted_content id=\"1\">"
        rid = self.keep("s", prompt_id="")
        self.pad("s")
        self.log("s", [human("先看别的", "p8"), human(pasted, "p9"), said("好")])
        self.stop("s")
        self.assertEqual([path.stem for path in self.kept()], [rid])

    def early_subagent(self, session: str, entries: list) -> None:
        """A subagent that finished before the part of the session that is still read."""
        self.log(session, at("2026-01-01T00:00:00Z", entries), "early")
        self.log(session, at("2026-01-01T01:00:00Z", [said("x" * 1000) for _ in range(self.LIMIT // 1000 + 2)]))

    def test_early_subagent_receipt_allows_the_local_write(self):
        for session, receipt in (("with", write_rule("some-retention")), ("without", [said("没写")])):
            self.early_subagent(session, receipt)
            self.log(session, at("2026-01-01T02:00:00Z", [human("开始")] + tool(SEARCH, {"query": "x"}, {"records": []})))
        self.assertEqual(self.write_tool("with", self.memory_file(), RULE), {})
        self.assertEqual(self.write_tool("without", self.memory_file(), RULE).get("permissionDecision"), "deny")

    def test_early_subagent_receipt_settles_and_is_not_an_unsaved_write(self):
        rid = self.keep("s")
        self.early_subagent("s", write_rule(rid))
        proc = self.stop("s")
        self.assertEqual(self.kept(), [])
        self.assertEqual((proc.returncode, proc.stdout, proc.stderr), (0, "", ""), "its checkpoint may not have been read")

    def test_receipt_beyond_the_total_of_the_subagents_settles(self):
        rid = self.keep("s")
        self.log("s", write_rule(rid), "a0")
        self.pad("s", "a1")
        self.date("a0", 60)
        self.assertLess(self.transcript("s").stat().st_size, self.LIMIT)
        self.stop("s")
        self.assertEqual(self.kept(), [])

    def date(self, subagent: str, later: float) -> None:
        """Date a subagent's file `later` seconds after a1's was written, and a1's after that."""
        folder = self.transcript("s").with_suffix("") / "subagents"
        written = (folder / "agent-a1.jsonl").stat().st_mtime
        for name, seconds in ((subagent, later), ("a1", 120)):
            os.utime(folder / f"agent-{name}.jsonl", (written + seconds, written + seconds))

    def test_subagent_that_ended_before_the_rule_was_kept_is_not_searched(self):
        rid = self.keep("s")
        self.log("s", write_rule(rid), "a0")
        self.pad("s", "a1")
        self.date("a0", -3600)
        self.stop("s")
        self.assertEqual([path.stem for path in self.kept()], [rid])

    def many_sessions(self) -> tuple:
        """Two kept rules in each of three long sessions, listed so that the sessions alternate."""
        rules, items = load_rules(), []
        for index in range(6):
            session = f"m{index % 3}"
            items.append(rules.retain(self.data, "quote", session, str(self.transcript(session)), RULE + str(index),
                                      prompt_id=f"p{index}"))
        for index in range(3):
            self.pad(f"m{index}")
        return rules, items

    def test_each_session_is_read_once_for_all_its_rules(self):
        with mock.patch.dict(os.environ, self.env, clear=True):
            rules, items = self.many_sessions()
            read = []
            tail = rules.guard.tail_text
            with mock.patch.object(rules.guard, "tail_text", lambda path: read.append(path.stem) or tail(path)):
                left = rules.settle(items)
        self.assertEqual(len(left), 6)
        self.assertEqual(sorted(read), ["m0", "m1", "m2"])

    def test_rules_not_reached_in_time_are_neither_judged_nor_dropped(self):
        with mock.patch.dict(os.environ, self.env, clear=True):
            rules, items = self.many_sessions()
            with mock.patch.object(rules, "READ_SECONDS", -1):
                self.assertEqual({verdict for _, verdict in rules.settle(items)}, {"unread"})
                context = rules.carry(self.data, "next", "", "", 9000)
        self.assertEqual(len(self.kept()), 6)
        self.assertIn("还有 6 条", context)


class LocalMemoryTest(Harness):
    def connect(self, session: str) -> None:
        self.log(session, [human("开始")] + tool(SEARCH, {"query": "x"}, {"records": []}))

    def test_20_local_memory_only_is_blocked(self):
        self.connect("s")
        for path in (self.memory_file(), self.home / ".claude" / "CLAUDE.md", self.home / ".codex" / "AGENTS.md"):
            with self.subTest(path=path.name):
                decision = self.write_tool("s", path, RULE)
                self.assertEqual(decision.get("permissionDecision"), "deny")
        out = self.hook("PreToolUse", "s", agent_id="a1", tool_name="Edit",
                        tool_input={"file_path": str(self.memory_file()), "old_string": "", "new_string": RULE})
        self.assertIn('"deny"', out, "subagents are blocked too")

    def test_20_pointer_receipt_and_not_a_rule_are_allowed(self):
        self.connect("s")
        path = self.memory_file()
        self.assertEqual(self.write_tool("s", path, f"- [备份规矩](Whimwren 记录 {RECORD})"), {})
        self.assertEqual(self.write_tool("s", path, "不是规矩：本机工具路径\n构建目录在 D 盘"), {})
        self.log("s", write_rule("some-retention"))
        self.assertEqual(self.write_tool("s", path, RULE), {})

    def test_20_files_inside_a_repository_are_not_managed(self):
        self.connect("s")
        for name in ("CLAUDE.md", "AGENTS.md"):
            self.assertEqual(self.write_tool("s", Path(self.tmp.name) / "repo" / name, RULE), {})

    def test_21_offline_write_is_allowed_and_listed_for_backfill(self):
        decision = self.write_tool("s", self.memory_file(), RULE)
        self.assertNotIn("permissionDecision", decision)
        self.assertIn("待补", decision["additionalContext"])
        context = self.prompt("next", "继续")
        self.assertIn("本机记忆类", context)
        self.assertIn(RULE, context)
        self.assertEqual(len(self.kept()), 1, "never dropped by the source check")

    def test_21_going_offline_mid_session_allows_the_write(self):
        self.connect("s")
        self.assertEqual(self.write_tool("s", self.memory_file(), RULE).get("permissionDecision"), "deny")
        self.log("s", tool(SEARCH, {"query": "x"}, "MCP error -32001: Request timed out", True))
        self.assertIn("待补", self.write_tool("s", self.memory_file(), RULE).get("additionalContext", ""))


def load_rules():
    spec = importlib.util.spec_from_file_location("whimwren_rules_under_test", RULES)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class ParallelHooksTest(Harness):
    """The Host runs the hooks of one event, and of several sessions, in parallel."""

    def test_two_sessions_taking_over_one_retention_are_both_recorded(self):
        rules = load_rules()
        item = rules.retain(self.data, "quote", "origin", "t0", RULE)
        first, second = rules.read_retention(item.path), rules.read_retention(item.path)
        first.hand_to("a", "ta")
        second.hand_to("b", "tb")
        self.assertEqual({one["session"] for one in rules.read_retention(item.path).handled}, {"a", "b"})

    def test_a_stale_copy_does_not_bring_a_settled_retention_back(self):
        rules = load_rules()
        item = rules.retain(self.data, "quote", "origin", "t0", RULE)
        stale = rules.read_retention(item.path)
        item.delete()
        stale.hand_to("a", "ta")
        self.assertEqual(self.kept(), [])

    def test_a_state_update_is_read_and_written_under_one_lock(self):
        rules = load_rules()
        free, read, write = [], rules.load_state, rules.save_state

        def watch(step):
            def watched(*args):
                with rules.locked(Path(self.tmp.name) / "whimwren-rules", wait=0) as got:
                    free.append(got)  # got it: the update in progress does not hold it
                return step(*args)
            return watched

        payload = {"session_id": "s"}
        with mock.patch.object(rules, "load_state", watch(read)), \
                mock.patch.object(rules, "save_state", watch(write)), \
                mock.patch.object(rules.tempfile, "gettempdir", lambda: self.tmp.name), \
                mock.patch.dict(os.environ, {"CLAUDE_PLUGIN_DATA": str(self.data)}):
            rules.mark_reported(payload, ["rules-delivery:one"])
            rules.mark_reported(payload, ["rules-delivery:two"])
            self.assertEqual(free, [False] * 4)
            self.assertEqual(read("s")["missing"], ["one", "two"])

    def test_a_lock_held_elsewhere_does_not_hold_up_the_message(self):
        rules = load_rules()
        with rules.locked(self.data / "rules") as held, \
                rules.locked(Path(self.tmp.name) / "whimwren-rules") as state_held:
            self.assertTrue(held and state_held)
            # A hook that waited for the lock to come free would never return.
            self.assertIn("像是长期规矩", self.prompt("s", RULE))
        self.assertEqual(len(self.kept()), 1)


class CarriedDefectsTest(Harness):
    def connect(self, session: str) -> None:
        self.log(session, [human("开始")] + tool(SEARCH, {"query": "x"}, {"records": []}))

    def test_20_a_record_id_on_one_line_does_not_pass_the_other_lines(self):
        self.connect("s")
        self.log("s", write_rule("some-retention"))
        content = f"- [备份规矩](Whimwren 记录 {RECORD})\n以后周五下午一律不许发布任何东西"
        decision = self.write_tool("s", self.memory_file(), content)
        self.assertEqual(decision.get("permissionDecision"), "deny")

    def test_20_pointer_lines_and_stored_lines_together_are_allowed(self):
        self.connect("s")
        self.log("s", write_rule("some-retention"))
        content = f"---\n- [备份规矩](Whimwren 记录 {RECORD})\n{RULE}"
        self.assertEqual(self.write_tool("s", self.memory_file(), content), {})

    def test_21_offline_write_that_cannot_be_noted_says_so(self):
        self.data.write_text("a file where the data directory should be", encoding="utf-8")
        out = self.hook("PreToolUse", "s", tool_name="Write",
                        tool_input={"file_path": str(self.memory_file()), "content": RULE})
        self.assertIn("记待补失败", out)
        self.assertNotIn('"deny"', out)
        self.assertIn("systemMessage", json.loads(out))

    def test_06_host_entries_without_origin_are_not_the_owner(self):
        for index, flag in enumerate(("isMeta", "isCompactSummary")):
            with self.subTest(flag=flag):
                session = f"s{index}"
                self.prompt(session, RULE)
                bare = human(RULE)
                del bare["origin"]
                bare[flag] = True
                self.log(session, [bare, said("收到")])
                self.assertEqual(self.stop(session).returncode, 0)
                self.assertEqual(self.kept(), [])

    def test_instructions_say_not_to_wrap_the_mark_in_backticks(self):
        self.assertIn("不要包反引号", self.prompt("s", RULE))
        self.log("s", [human(RULE), said("好")])
        self.assertIn("不要包反引号", self.stop("s").stderr)

    def test_unverifiable_items_do_not_crowd_out_the_others(self):
        self.prompt("gone", "以后日志都写中文")
        (lost,) = self.kept()
        self.write_tool("offline", self.memory_file(), RULE)
        (noted,) = set(self.kept()) - {lost}
        context = self.prompt("next", "继续")
        self.assertLess(context.index(noted.stem), context.index(lost.stem))

    def test_stop_says_when_the_rules_check_cannot_run(self):
        broken = Path(self.tmp.name) / "broken"
        broken.mkdir()
        shutil.copy(GUARD, broken / GUARD.name)
        (broken / "whimwren_rules.py").write_text("raise RuntimeError('broken install')\n", encoding="utf-8")
        self.log("s", [human("开始"), said("好")])
        payload = json.dumps({"hook_event_name": "Stop", "session_id": "s",
                              "transcript_path": str(self.transcript("s"))})
        first = self.run_script(broken / GUARD.name, payload)
        self.assertEqual(first.returncode, 0, first.stderr)
        self.assertIn("没有运行", json.loads(first.stdout)["systemMessage"])
        second = self.run_script(broken / GUARD.name, payload)
        self.assertEqual((second.returncode, second.stdout), (0, ""), "said once per session")
        self.log("s", tool(MUTATE, {"scope": "global"}, {"status": "committed", "record_id": RECORD}))
        blocked = self.run_script(broken / GUARD.name, payload)
        self.assertEqual(blocked.returncode, 2)
        self.assertNotIn("Traceback", blocked.stderr)


class FailOpenTest(Harness):
    NOT_KEPT = "本机留存失败，请本轮直接写进 Whimwren"

    def test_bad_input_and_unwritable_data_never_block(self):
        proc = self.run_script(RULES, "not json")
        self.assertEqual((proc.returncode, proc.stdout), (0, ""))
        self.data.write_text("a file where the data directory should be", encoding="utf-8")
        self.assertIn(self.NOT_KEPT, self.prompt("s", RULE))  # prompt() asserts exit 0

    def test_unencodable_message_is_reported_as_not_kept(self):
        payload = {"hook_event_name": "UserPromptSubmit", "session_id": "s", "prompt_id": "p1",
                   "transcript_path": str(self.transcript("s")), "prompt": RULE + "\ud800"}
        proc = self.run_script(RULES, json.dumps(payload))  # the lone surrogate travels as an escape
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn(self.NOT_KEPT, proc.stdout)
        self.assertEqual(self.kept(), [])

    def test_capture_switch_stops_keeping_only(self):
        env = {**self.env, "WHIMWREN_RULES_CAPTURE": "off"}
        self.assertEqual(self.prompt("s", RULE, env=env), "")
        self.assertEqual(self.kept(), [])
        out = self.hook("PreToolUse", "s", env=env, tool_name="Write",
                        tool_input={"file_path": str(self.memory_file()), "content": RULE})
        self.assertIn("待补", out, "the other hooks stay on")

    def test_memory_guard_switch_lets_the_write_through(self):
        self.log("s", [human("开始")] + tool(SEARCH, {"query": "x"}, {"records": []}))
        env = {**self.env, "WHIMWREN_RULES_MEMORY_GUARD": "off"}
        out = self.hook("PreToolUse", "s", env=env, tool_name="Write",
                        tool_input={"file_path": str(self.memory_file()), "content": RULE})
        self.assertEqual(out, "")

    def test_stop_switch_keeps_the_retention_without_blocking(self):
        self.keep("s")
        proc = self.stop("s", env={**self.env, "WHIMWREN_RULES_STOP": "off"})
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(self.kept()), 1)

    def test_delivery_switch_stops_the_check(self):
        self.env.pop("WHIMWREN_RULES_DELIVERY")
        env = {**self.env, "WHIMWREN_RULES_DELIVERY": "off"}
        self.prompt("s", "开始", env=env)
        self.log("s", [human("开始"), said("好")])
        self.assertEqual(self.prompt("s", "继续", env=env), "")
        self.assertEqual(self.stop("s", env=env).returncode, 0)
        self.assertEqual(self.stop("s").returncode, 2, "it would have been reported")

    def test_switch_turns_the_hooks_off(self):
        env = {**self.env, "WHIMWREN_RULES": "off"}
        self.assertEqual(self.prompt("s", RULE, env=env), "")
        self.assertEqual(self.kept(), [])


def handlers(event: str) -> list:
    """(matcher, handler) of every handler the plugin registers for one event."""
    return [(group.get("matcher"), handler) for group in json.loads((PLUGIN / "hooks" / "hooks.json").read_text(encoding="utf-8"))["hooks"].get(event, [])
            for handler in group["hooks"]]


def rules_brief(event: str, **extra) -> dict:
    return {"type": "mcp_tool", "server": "plugin:whimwren:whimwren", "tool": "whimwren_rules_brief",
            "input": {"event": event, "client_session_id": "${session_id}", **extra}, "timeout": 30}


OTHER_HOOKS = ("whimwren_client_report.py", "whimwren_work_claim_guard.py", "whimwren_key_", "whimwren_decision_")


class PluginWiringTest(unittest.TestCase):
    """How the Claude Code plugin registers these hooks. Here, so a required suite runs it."""

    def test_the_plugin_declares_one_connection_with_no_key(self) -> None:
        self.assertEqual(json.loads((PLUGIN / ".mcp.json").read_text(encoding="utf-8")), {"mcpServers": {
            "whimwren": {"type": "http", "url": "https://whimwren.com/mcp?via=plugin"}}})

    def test_there_is_one_plugin_and_it_is_called_whimwren(self) -> None:
        # Owner 2026-12-26: one plugin, Whimwren; features are upgrades of it, never a second plugin.
        name = json.loads((PLUGIN / ".claude-plugin" / "plugin.json").read_text(encoding="utf-8"))["name"]
        self.assertEqual(name, "whimwren")
        market = json.loads((ROOT / ".claude-plugin" / "marketplace.json").read_text(encoding="utf-8"))
        self.assertEqual([entry["name"] for entry in market["plugins"]], [name])
        wired = json.loads((PLUGIN / "hooks" / "hooks.json").read_text(encoding="utf-8"))["hooks"]
        servers = {handler["server"] for groups in wired.values() for group in groups
                   for handler in group["hooks"] if handler["type"] == "mcp_tool"}
        self.assertEqual(servers, {f"plugin:{name}:whimwren"})

    def test_rules_are_fetched_at_the_first_message_after_clear_or_compact_and_for_subagents(self) -> None:
        for event, matcher, wanted in (("UserPromptSubmit", None, rules_brief("UserPromptSubmit")),
                                       ("SessionStart", "clear|compact", rules_brief("SessionStart", force=True)),
                                       ("SubagentStart", None, rules_brief("SubagentStart"))):
            with self.subTest(event=event):
                found = [(m, h) for m, h in handlers(event) if h["type"] == "mcp_tool"]
                self.assertEqual(found, [(matcher, wanted)])

    def test_the_local_script_runs_on_prompts_and_file_writes(self) -> None:
        for event, matcher in (("UserPromptSubmit", None), ("PreToolUse", "Write|Edit|MultiEdit|NotebookEdit")):
            with self.subTest(event=event):
                ((found, handler),) = [(m, h) for m, h in handlers(event) if h["type"] == "command"
                                       and not any(name in h["command"] for name in OTHER_HOOKS)]
                self.assertEqual(found, matcher)
                self.assertIn("hooks/whimwren_rules.py", handler["command"])
                # This repository's own settings do not register these events: no "already runs here" prefix.
                self.assertNotIn("CLAUDE_PROJECT_DIR", handler["command"])


class PluginCommandTest(unittest.TestCase):
    """The registered commands, run by sh as the Host runs them, from a plugin path with spaces."""

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.plugin = self.base / "plugin with space"
        shutil.copytree(PLUGIN, self.plugin)
        self.data = self.base / "data with space"

    def run_command(self, event: str, payload: dict, matcher: str | None = None, **extra) -> subprocess.CompletedProcess:
        # Those have their own tests (test_claude_code_plugin and the end of this file).
        (handler,) = [h for m, h in handlers(event) if h["type"] == "command" and (matcher is None or m == matcher)
                      and not any(name in h["command"] for name in OTHER_HOOKS)]
        env = {key: value for key, value in os.environ.items()
               if not key.startswith(("WHIMWREN_", "CLAUDE_"))}
        env.update(CLAUDE_PLUGIN_ROOT=self.plugin.as_posix(), CLAUDE_PLUGIN_DATA=self.data.as_posix(),
                   CLAUDE_PROJECT_DIR=ROOT.as_posix(), HOME=str(self.base), USERPROFILE=str(self.base),
                   TMPDIR=str(self.base), TEMP=str(self.base), TMP=str(self.base))
        env.update(extra)
        payload = {"hook_event_name": event, "session_id": "s", "transcript_path": str(self.base / "s.jsonl"), **payload}
        return subprocess.run(["sh", "-c", handler["command"]], input=json.dumps(payload), encoding="utf-8",
                              capture_output=True, env=env)

    def test_a_rule_is_kept_even_inside_this_repository(self) -> None:
        run = self.run_command("UserPromptSubmit", {"prompt": "以后都用中文回复", "prompt_id": "p1"})
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn("hookSpecificOutput", run.stdout)
        self.assertEqual(len(list((self.data / "rules").glob("*.txt"))), 1)

    def test_missing_python_is_said_once_at_session_start_only(self) -> None:
        broken = {"WHIMWREN_HOOK_PYTHON": (self.base / "no-python").as_posix()}
        said = self.run_command("SessionStart", {"source": "startup"}, matcher="startup", **broken)
        self.assertEqual(said.returncode, 0, said.stderr)
        self.assertIn("自动存没有启用", json.loads(said.stdout)["systemMessage"])
        for event, payload in (("UserPromptSubmit", {"prompt": "以后都用中文回复"}),
                               ("PreToolUse", {"tool_name": "Write"}), ("Stop", {})):
            with self.subTest(event=event):
                elsewhere = {"CLAUDE_PROJECT_DIR": self.base.as_posix()} if event == "Stop" else {}
                run = self.run_command(event, payload, **broken, **elsewhere)
                self.assertEqual((run.returncode, run.stdout, run.stderr), (0, "", ""))

    def test_working_python_says_nothing_at_session_start(self) -> None:
        run = self.run_command("SessionStart", {"source": "startup"}, matcher="startup")
        self.assertEqual((run.returncode, run.stdout, run.stderr), (0, "", ""))

    def test_switched_off_capture_does_not_report_missing_python(self) -> None:
        for name in ("WHIMWREN_RULES", "WHIMWREN_RULES_CAPTURE"):
            with self.subTest(name=name):
                run = self.run_command("SessionStart", {"source": "startup"}, matcher="startup",
                                       WHIMWREN_HOOK_PYTHON="no-python", **{name: "off"})
                self.assertEqual((run.returncode, run.stdout), (0, ""))

    def test_launcher_stays_loud_for_other_callers(self) -> None:
        env = {**os.environ, "WHIMWREN_HOOK_PYTHON": "no-such-python"}
        env.pop("WHIMWREN_HOOK_QUIET", None)
        run = subprocess.run(["sh", (ROOT / "scripts" / "hooks" / "run_python.sh").as_posix(), "-c", ""],
                             env=env, capture_output=True)
        self.assertNotEqual(run.returncode, 0)


# The lease key hooks: whimwren_key_state.py, whimwren_key_reminder.py, whimwren_key_restore.py, and what the claim
# guard does with a claim nobody confirmed yet. No test waits or reads the time: the functions take `now`, and the
# scripts are only started with times far in the past or the future.
HOST_ARGUMENTS = key_restore.host_arguments
NOW = datetime(2026, 12, 30, 12, 0, tzinfo=timezone.utc)
ONE = "11111111-1111-4111-8111-111111111111"
TWO = "22222222-2222-4222-8222-222222222222"
SESSION = "5e551011-0000-4000-8000-000000000001"
SCOPE = "project:0597aa60-9b98-4da6-a4ab-63d7705b632f"
CLAIM = "mcp__Whimwren__whimwren_work_claim"
RENEW = "mcp__Whimwren__whimwren_work_renew"
TAKEOVER = "mcp__Whimwren__whimwren_work_takeover"
RELEASE = "mcp__Whimwren__whimwren_work_release"
RESUME = "mcp__Whimwren__whimwren_session_resume"
FAR = "2099-01-01T00:00:00+00:00"


def key(letter: str) -> str:
    """A made-up key: right in form, never issued."""
    return "whimwren_lk_" + letter * 64


def key_time(**delta) -> str:
    return (NOW + timedelta(**delta)).isoformat()


def view(claim_id: str = ONE, **changes) -> dict:
    return {"claim_id": claim_id, "task_id": TWO, "context_key": SCOPE, "status": "ACTIVE", "fence": 1,
            "lease_version": 1, "expires_at": key_time(hours=2), "hard_deadline_at": key_time(hours=24),
            "write_set": ["src/a.py"], **changes}


def answer(claim: dict, **more) -> dict:
    return {"status": "committed", "claim": claim, **more}


class KeyCase(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.project = self.home / "project"
        (self.project / "src").mkdir(parents=True)
        (self.home / "tmp").mkdir()
        kept = {name: value for name, value in os.environ.items()
                if name not in key_restore.RECORDING and not name.startswith(("WHIMWREN_", "CLAUDE"))}
        self.env = {**kept, "TMPDIR": str(self.home / "tmp"), "TEMP": str(self.home / "tmp"),
                    "TMP": str(self.home / "tmp"), "CLAUDE_PROJECT_DIR": str(self.project),
                    "CLAUDE_PID": str(os.getpid())}
        for patch in (mock.patch.dict(os.environ, self.env, clear=True),
                      mock.patch.object(tempfile, "tempdir", str(self.home / "tmp")),
                      mock.patch.object(key_restore, "host_arguments", return_value=["claude"])):
            patch.start()
            self.addCleanup(patch.stop)
        folder = self.home / ".claude" / "projects" / "-project"
        folder.mkdir(parents=True)
        self.transcript = folder / f"{SESSION}.jsonl"
        self.transcript.touch(mode=0o600)
        self.count = 0

    def payload(self, event: str, **more) -> dict:
        return {"hook_event_name": event, "session_id": SESSION, "transcript_path": str(self.transcript),
                "cwd": str(self.project), **more}

    def call(self, tool: str, given: dict, body: dict, now: datetime = NOW, written: bool = True,
             answered: bool = True, error: bool = False, **more) -> str:
        """One Whimwren call as the hooks and the transcript see it."""
        self.count += 1
        use = f"toolu_{self.count:04d}"
        text = [{"type": "text", "text": json.dumps(body)}]
        if not error:
            key_state.record(self.payload("PostToolUse", tool_name=tool, tool_input=given, tool_response=text,
                                          tool_use_id=use, **more), now)
        entries = []
        if written:
            entries.append({"type": "assistant", "message": {"role": "assistant", "content": [
                {"type": "tool_use", "id": use, "name": tool, "input": given}]}})
        if written and answered:
            block = {"type": "tool_result", "tool_use_id": use, "content": text}
            entries.append({"type": "user", "message": {"role": "user", "content": [
                {**block, "is_error": True} if error else block]}})
        self.write(*entries, isSidechain=bool(more.get("agent_id")))
        return use

    def write(self, *entries, session: str = SESSION, isSidechain: bool = False) -> None:
        with self.transcript.open("a", encoding="utf-8") as handle:
            for entry in entries:
                handle.write(json.dumps({"sessionId": session, "isSidechain": isSidechain, **entry}) + "\n")

    def claim(self, letter: str = "a", claim_id: str = ONE, **changes) -> None:
        self.call(CLAIM, {"task_id": TWO}, answer(view(claim_id, **changes), lease_key=key(letter)))

    def ack(self, letter: str = "a", claim_id: str = ONE, **more) -> str:
        return self.call(RENEW, {"action": "ack_key", "claim_id": claim_id, "lease_key": key(letter)},
                         answer(view(claim_id)), **more)

    def near_expiry(self, now: datetime, **more) -> str | None:
        return key_state.near_expiry(self.payload("UserPromptSubmit", **more), now)

    def claims(self) -> dict:
        return key_state.load(SESSION)["claims"]


class StateTest(KeyCase):
    def test_no_key_is_ever_stored(self):
        self.claim("a", confirmed=False, confirm_by=key_time(minutes=5))
        self.ack("a")
        self.call(TAKEOVER, {"claim_id": ONE}, answer(view(), lease_key=key("b"), key_status="confirm_to_move",
                                                      confirm_by=key_time(minutes=5)))
        files = [path for path in (self.home / "tmp").rglob("*") if path.is_file()]
        self.assertTrue(files)
        for path in files:
            self.assertNotIn(b"whimwren_lk_", path.read_bytes())

    def test_a_hold_is_unconfirmed_until_an_answer_says_otherwise(self):
        self.claim(confirmed=False, confirm_by=key_time(minutes=5), expires_at=key_time(minutes=5))
        self.assertIn(ONE, key_state.unconfirmed(key_state.load(SESSION), NOW))
        self.assertNotIn(ONE, key_state.unconfirmed(key_state.load(SESSION), NOW + timedelta(minutes=5)))
        self.assertEqual(key_state.held(key_state.load(SESSION), NOW + timedelta(minutes=5)), {})
        self.ack()  # an answer without the field: the switch was turned off in between
        self.assertNotIn("confirmed", self.claims()[ONE])

    def test_a_move_waits_beside_the_own_claim(self):
        self.claim()
        self.call(RENEW, {"claim_id": ONE}, answer(view(confirmed=True), lease_key=key("b"),
                                                   key_status="confirm_to_move", confirm_by=key_time(minutes=5)))
        state = key_state.load(SESSION)
        self.assertIn(ONE, state["claims"])
        self.assertIn(ONE, key_state.waiting(state, NOW))
        self.assertEqual(key_state.waiting(state, NOW + timedelta(minutes=6)), {})
        self.ack("b")
        self.assertEqual(key_state.load(SESSION)["waiting"], {})

    def test_another_holders_claim_is_not_taken_for_ours_before_the_move(self):
        self.call(TAKEOVER, {"claim_id": ONE}, answer(view(confirmed=True), lease_key=key("b"),
                                                      key_status="confirm_to_move", confirm_by=key_time(minutes=5)))
        self.assertEqual(self.claims(), {})

    def test_release_takeover_and_refusal(self):
        self.claim()
        self.call(RENEW, {"claim_id": ONE}, {"status": "error", "error_code": "work_claim_no_progress"})
        self.assertIn(ONE, self.claims())
        self.call(TAKEOVER, {"claim_id": ONE}, answer(view(TWO), lease_key=key("b")))
        self.assertEqual(list(self.claims()), [TWO])
        self.call(RELEASE, {"claim_id": TWO}, answer(view(TWO, status="RELEASED")))
        self.assertEqual(self.claims(), {})

    def test_resume_updates_own_claims_and_leaves_the_rest(self):
        self.claim()
        self.claim("b", TWO)
        listed = {"context_key": SCOPE, "active_work_claims": [
            view(expires_at=key_time(hours=3)), view("33333333-3333-4333-8333-333333333333", holder_session_ref="another")]}
        self.call(RESUME, {}, listed)
        self.assertEqual(list(self.claims()), [ONE])
        self.assertEqual(self.claims()[ONE]["expires_at"], key_time(hours=3))
        self.call(RESUME, {}, {"context_key": "global", "active_work_claims": []})
        self.assertEqual(list(self.claims()), [ONE])

    def test_near_expiry_is_said_once_per_lease(self):
        self.claim()
        self.assertIsNone(self.near_expiry(NOW + timedelta(minutes=80)))
        text = self.near_expiry(NOW + timedelta(minutes=91))
        self.assertIn("ends 14:00Z", text)
        self.assertNotIn("whimwren_lk_", text)
        self.assertIsNone(self.near_expiry(NOW + timedelta(minutes=95)))
        self.call(RENEW, {"claim_id": ONE}, answer(view(expires_at=key_time(hours=3))))
        self.assertIn("ends 15:00Z", self.near_expiry(NOW + timedelta(minutes=151)))
        self.assertIsNone(self.near_expiry(NOW + timedelta(hours=4)))

    def test_near_expiry_is_silent_for_holds_short_leases_and_subagents(self):
        self.claim(confirmed=False, confirm_by=key_time(minutes=5), expires_at=key_time(minutes=5))
        self.assertIsNone(self.near_expiry(NOW))
        self.claim(expires_at=key_time(minutes=20))
        self.assertIsNone(self.near_expiry(NOW))
        self.call(CLAIM, {}, answer(view(TWO), lease_key=key("b")), agent_id="agent-1")
        self.assertIsNone(self.near_expiry(NOW + timedelta(minutes=100)))

    def test_a_subagent_neither_hears_nor_uses_up_the_expiry_reminder(self):
        self.claim()
        late = NOW + timedelta(minutes=100)
        self.assertIsNone(self.near_expiry(late, agent_id="agent-1"))
        with mock.patch.dict(os.environ, {"WHIMWREN_KEY_REMINDER": "off"}):
            self.assertIsNone(self.near_expiry(late))
        self.assertIn("ends 14:00Z", self.near_expiry(late))

    def test_a_claim_that_went_to_another_session_is_forgotten(self):
        for change in ({"holder_session_ref": "another"}, {"fence": 2}):
            with self.subTest(change=change):
                self.claim(holder_session_ref="mine")
                self.call(RESUME, {}, {"context_key": SCOPE, "active_work_claims": [view(holder_session_ref="mine")]})
                self.assertIn(ONE, self.claims())
                self.call(RESUME, {}, {"context_key": SCOPE, "active_work_claims": [
                    view(**{"holder_session_ref": "mine", **change})]})
                self.assertEqual(self.claims(), {})

    def test_a_resume_settles_a_waiting_move(self):
        def move() -> None:
            self.call(TAKEOVER, {"claim_id": ONE, "holder_session_ref": "new"}, answer(
                view(holder_session_ref="old"), lease_key=key("b"), key_status="confirm_to_move", confirm_by=key_time(minutes=5)))

        def resume(**changes) -> dict:
            self.call(RESUME, {}, {"context_key": SCOPE, "active_work_claims": [
                view(**{"holder_session_ref": "old", **changes})]})
            return key_state.load(SESSION)
        move()
        self.assertIn(ONE, resume(confirmed=True, pending_move={"mode": "takeover"})["waiting"])
        self.assertIn(ONE, key_state.waiting(resume(), NOW))  # a view without the field says nothing about it
        dropped = resume(confirmed=True)
        self.assertEqual((key_state.waiting(dropped, NOW), dropped["claims"]), ({}, {}))
        self.assertEqual(resume(confirmed=True, fence=2)["claims"], {})  # and a later holder is not this session
        self.call(RESUME, {}, {"context_key": SCOPE, "active_work_claims": []})
        self.assertEqual(key_state.load(SESSION), {"claims": {}, "waiting": {}})
        move()
        third = resume(fence=2, holder_session_ref="third")  # another session took it over
        self.assertEqual((key_state.waiting(third, NOW), third["claims"]), ({}, {}))
        move()
        state = resume(fence=2, holder_session_ref="new")  # it was made, but the answer did not arrive
        self.assertEqual((list(state["claims"]), state["waiting"]), ([ONE], {}))

    @unittest.skipUnless(hasattr(os, "getuid"), "POSIX users")
    def test_each_user_has_an_own_folder(self):
        with mock.patch.object(os, "getuid", return_value=4242):
            self.assertEqual(key_state.state_path(SESSION).parent.name, "whimwren-keys-4242")

    def test_the_latest_end_is_not_offered_for_renewal(self):
        self.claim(hard_deadline_at=key_time(hours=2))
        self.assertIn("cannot be extended", self.near_expiry(NOW + timedelta(minutes=100)))


class ReminderTest(KeyCase):
    def test_compaction_reminder_names_claims_and_no_key(self):
        self.assertIsNone(key_reminder.reminder(self.payload("PreCompact"), NOW))
        self.claim()
        text = key_reminder.reminder(self.payload("PreCompact"), NOW)
        self.assertIn(ONE, text)
        self.assertIn("nowhere but the summary", text)
        self.assertNotIn(key("a"), text)
        self.assertIsNone(key_reminder.reminder(self.payload("PreCompact"), NOW + timedelta(hours=25)))

    def test_a_lease_the_ci_may_have_extended_still_counts(self):
        self.claim()
        self.assertIn(ONE, key_reminder.reminder(self.payload("PreCompact"), NOW + timedelta(hours=5)))

    def test_subagents_are_told_whose_claim_it_is(self):
        self.assertIsNone(key_reminder.reminder(self.payload("SubagentStart"), NOW))
        self.claim()
        text = key_reminder.reminder(self.payload("SubagentStart"), NOW)
        self.assertIn(ONE, text)
        self.assertNotIn("whimwren_lk_", text)
        self.assertIn("do not claim, renew, release or take over any Task yourself", text)
        self.assertNotIn("of your own", text)

    def test_capability_line(self):
        start = self.payload("SessionStart", source="startup")
        self.assertEqual(key_reminder.reminder(start, NOW), "Whimwren: this session restores lease keys after compaction")
        with mock.patch.dict(os.environ, {"WHIMWREN_KEY_RESTORE": "off"}):
            self.assertEqual(key_reminder.reminder(start, NOW),
                             "Whimwren: this session only reminds about lease keys at compaction")
        self.assertIsNone(key_reminder.reminder({**start, "source": "compact"}, NOW))
        self.assertIsNone(self.outside(start))

    def outside(self, start: dict):
        import whimwren_work_claim_guard as guard
        with mock.patch.object(guard, "uses_claims", return_value=False):
            return key_reminder.reminder(start, NOW)


class RestoreTest(KeyCase):
    def after(self, now: datetime = NOW, **changes) -> str:
        sleeps = []
        ticks = iter(range(1000))
        text = key_restore.after_compaction(self.payload("SessionStart", source="compact", **changes), now,
                                        tick=lambda: next(ticks), sleep=sleeps.append)
        self.assertLessEqual(len(text.encode("utf-8")), 1024)
        return text

    def test_the_current_key_comes_back(self):
        self.claim("a")
        self.ack("a")
        text = self.after()
        self.assertTrue(text.startswith(key_reminder.RESTORES))
        self.assertIn(f"claim_id {ONE} scope {SCOPE} lease_key {key('a')}", text)
        self.assertIn("ack_key", text)

    def test_the_last_of_several_keys(self):
        self.claim("a")
        self.ack("a")
        self.call(RENEW, {"claim_id": ONE, "lease_key": key("a")}, answer(view(), lease_key=key("b")))
        self.ack("b")
        text = self.after()
        self.assertIn(key("b"), text)
        self.assertNotIn(key("a"), text)

    def test_both_keys_while_the_new_one_is_not_confirmed(self):
        self.claim("a")
        self.ack("a")
        self.call(RENEW, {"claim_id": ONE}, answer(view(confirmed=True), lease_key=key("b"),
                                                   key_status="confirm_to_move", confirm_by=key_time(minutes=5)))
        text = self.after()
        self.assertLess(text.index(key("b")), text.index(key("a")))

    def test_a_refused_new_key_is_not_handed_back(self):
        self.claim("a")
        self.ack("a")
        self.call(RENEW, {"claim_id": ONE}, answer(view(), lease_key=key("b")))
        self.call(RENEW, {"action": "ack_key", "claim_id": ONE, "lease_key": key("b")},
                  {"status": "error", "error_code": "work_claim_lease_key_invalid"}, error=True)
        text = self.after()
        self.assertIn(key("a"), text)
        self.assertNotIn(key("b"), text)

    def test_a_subagent_that_compacts_is_told_nothing(self):
        self.claim("a", expires_at=FAR, hard_deadline_at=FAR)
        for event, script in (("PreCompact", "reminder"), ("SessionStart", "restore")):
            for agent in (None, "agent-1"):
                result = subprocess.run([sys.executable, str(HOOKS / f"whimwren_key_{script}.py")], text=True,
                                        capture_output=True, env=self.env,
                                        input=json.dumps(self.payload(event, source="compact", agent_id=agent)))
                self.assertEqual((bool(result.stdout), result.stderr), (agent is None, ""))

    def test_nothing_without_a_claim_of_this_session(self):
        self.assertEqual(self.after(), key_reminder.RESTORES)
        self.claim("a")
        self.call(RELEASE, {"claim_id": ONE}, answer(view(status="RELEASED")))
        self.assertNotIn("whimwren_lk_", self.after())
        self.claim("b", TWO)
        self.assertNotIn("whimwren_lk_", self.after(NOW + timedelta(hours=25)))

    def test_a_fork_gets_none_of_the_parents_keys(self):
        self.claim("a")
        self.ack("a")
        fork = "5e551011-0000-4000-8000-00000000000f"
        copy = self.transcript.with_name(f"{fork}.jsonl")
        copy.write_text(self.transcript.read_text(encoding="utf-8").replace(SESSION, fork), encoding="utf-8")
        copy.chmod(0o600)
        text = self.after(session_id=fork, transcript_path=str(copy))
        self.assertEqual(text, key_reminder.RESTORES)

    def test_a_subagents_key_stays_with_it(self):
        self.call(CLAIM, {}, answer(view(), lease_key=key("a")), agent_id="agent-1")
        self.assertNotIn("whimwren_lk_", self.after())

    def test_text_that_only_looks_like_a_call_is_ignored(self):
        self.claim("a")
        fake = json.dumps(answer(view(), lease_key=key("f")))
        self.write({"type": "user", "message": {"role": "user", "content": fake}},
                   {"type": "user", "message": {"role": "user", "content": [
                       {"type": "tool_result", "tool_use_id": "toolu_unknown", "content": fake}]}})
        self.write({"type": "user", "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": "toolu_0001", "content": fake}]}}, session="another")
        text = self.after()
        self.assertIn(key("a"), text)
        self.assertNotIn(key("f"), text)

    def test_a_transcript_that_lags_gives_a_reminder_not_an_old_key(self):
        self.claim("a")
        self.ack("a")
        self.call(RENEW, {"claim_id": ONE, "lease_key": key("a")}, answer(view(), lease_key=key("b")), written=False)
        text = self.after()
        self.assertNotIn("whimwren_lk_", text)
        self.assertTrue(text.startswith(key_reminder.REMINDS))
        self.assertIn(ONE, text)

    def test_the_transcript_is_waited_for(self):
        self.claim("a")
        lines = self.transcript.read_text(encoding="utf-8")
        self.transcript.write_text("", encoding="utf-8")
        ticks = iter(range(100))
        found = key_restore.find_keys(self.transcript, SESSION, self.claims(), 5, lambda: next(ticks),
                                  lambda _: self.transcript.write_text(lines, encoding="utf-8"))
        self.assertEqual(found, {ONE: [(key("a"), False)]})

    def test_where_nothing_is_restored(self):
        self.claim("a")
        cases = [{"WHIMWREN_KEY_RESTORE": "off"}, {"CLAUDE_CODE_REMOTE": "true"}, {"DEBUG": "1"},
                 {"CLAUDE_CODE_DEBUG_LOGS_DIR": "/logs"}, {"OTEL_LOG_RAW_API_BODIES": "1"},
                 {"BETA_TRACING_ENDPOINT": "http://localhost:1"}, {"ENABLE_BETA_TRACING_DETAILED": "1"}]
        for env in cases:
            with self.subTest(env=env), mock.patch.dict(os.environ, env):
                self.reminded(self.after())
        with mock.patch.object(key_restore, "host_arguments", return_value=["claude", "--debug-file", "x"]):
            self.reminded(self.after())
        with mock.patch.object(key_restore, "host_arguments", return_value=None):
            self.reminded(self.after())
        with mock.patch.object(key_state, "can_keep", return_value=False):
            self.reminded(self.after())
        debug = self.home / ".claude" / "debug"
        debug.mkdir()
        (debug / f"{SESSION}.txt").touch()
        self.reminded(self.after())

    def test_the_command_line_of_the_host(self):
        with mock.patch.dict(os.environ, {"CLAUDE_PID": ""}):
            self.assertIsNone(HOST_ARGUMENTS())
        self.assertIsNone(key_restore.command_output([str(self.home / "no-such-program")], 1))
        self.assertIsNone(key_restore.command_output([sys.executable, "-c", ""], 20))
        line = '"C:\\\\Program Files\\\\claude.exe" "--debug-file" x'
        words = key_restore.command_output([sys.executable, "-c", f"print('{line}')"], 20)
        self.assertIn("--debug-file", words)
        with mock.patch.object(key_restore.os, "name", "nt"), mock.patch.object(key_restore, "command_output",
                                                                            return_value=words) as asked:
            self.assertEqual(HOST_ARGUMENTS(), words)
        self.assertIn(f"ProcessId={os.getpid()}", asked.call_args.args[0][-1])

    def test_an_answer_that_cannot_be_read_gives_no_older_key(self):
        self.claim("a")
        self.ack("a")
        use = self.call(RENEW, {"claim_id": ONE, "lease_key": key("a")}, answer(view(), lease_key=key("b")), answered=False)
        self.write({"type": "user", "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": use, "content": "Output too large, saved elsewhere"}]}})
        self.reminded(self.after())
        # The same when the hook could not read it either and so did not note the call.
        def forget(state: dict) -> None:
            state["claims"][ONE]["call"] = None
        key_state.update(key_state.state_path(SESSION), forget)
        self.reminded(self.after())
        self.call(RENEW, {"action": "ack_key", "claim_id": ONE, "lease_key": key("a")}, {"error": "x"}, error=True)
        self.reminded(self.after())
        self.ack("b")
        self.assertIn(key("b"), self.after())

    @unittest.skipIf(os.name == "nt", "POSIX links")
    def test_a_transcript_linked_into_a_synced_folder(self):
        self.claim("a")
        for name in ("Dropbox", "iCloudDrive", "My Drive", "CloudStorage", "Nextcloud"):
            with self.subTest(name=name):
                synced = self.home / name
                synced.mkdir()
                real = self.transcript.resolve()
                self.transcript.rename(synced / self.transcript.name)
                self.transcript.symlink_to(synced / self.transcript.name)
                self.reminded(self.after())
                self.transcript.unlink()
                (synced / self.transcript.name).rename(real)

    @unittest.skipIf(os.name == "nt", "POSIX file modes")
    def test_a_transcript_others_can_read(self):
        self.claim("a")
        self.transcript.chmod(0o644)
        self.reminded(self.after())

    def reminded(self, text: str) -> None:
        self.assertNotIn("whimwren_lk_", text)
        self.assertTrue(text.startswith(key_reminder.REMINDS), text)
        self.assertIn(ONE, text)

    def test_an_unknown_transcript_only_reminds(self):
        self.claim("a")
        self.transcript.write_bytes(b"\x00\xff not json\n[]\n{\"type\": 3}\n")
        self.reminded(self.after())

    def test_many_claims_stay_within_the_size(self):
        ids = [f"{n}{ONE[1:]}" for n in range(1, 6)]
        for n, claim_id in enumerate(ids):
            self.claim("abcde"[n], claim_id, expires_at=key_time(hours=2, minutes=n))
        text = self.after()
        self.assertEqual(text.count("whimwren_lk_"), 3)
        self.assertIn(key("e"), text)
        self.assertIn("2 more claim(s)", text)

    def test_the_script_writes_no_key_anywhere(self):
        self.claim("a", expires_at=FAR, hard_deadline_at=FAR)
        before = {path: path.read_bytes() for path in self.home.rglob("*") if path.is_file()}
        result = subprocess.run([sys.executable, str(HOOKS / "whimwren_key_restore.py")], text=True, capture_output=True,
                                input=json.dumps(self.payload("SessionStart", source="compact")), env=self.env)
        self.assertEqual((result.returncode, result.stderr), (0, ""))
        output = json.loads(result.stdout)["hookSpecificOutput"]
        self.assertEqual(output["hookEventName"], "SessionStart")
        self.assertIn(key("a"), output["additionalContext"])
        after = {path: path.read_bytes() for path in self.home.rglob("*") if path.is_file()}
        self.assertEqual(before, after)

    def test_an_error_says_nothing(self):
        self.claim("a")
        with mock.patch.object(key_restore, "find_keys", side_effect=ValueError(key("a"))):
            self.reminded(self.after())


class UnconfirmedGuardTest(KeyCase):
    def hook(self, event: str, script: str = "whimwren_work_claim_guard.py", **more) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, str(HOOKS / script)], input=json.dumps(self.payload(event, **more)),
                              text=True, capture_output=True, env=self.env)

    def post(self, tool: str, given: dict, body: dict) -> None:
        self.assertEqual(self.hook("PostToolUse", tool_name=tool, tool_input=given, tool_response=body,
                                   tool_use_id="toolu_1").returncode, 0)

    def hold(self, claim_id: str = ONE, **changes) -> dict:
        return view(claim_id, confirmed=False, confirm_by=FAR, expires_at=FAR, hard_deadline_at=FAR, **changes)

    def tried(self) -> dict:
        calls = {"edit": ("Edit", {"file_path": str(self.project / "src" / "a.py")}),
                 "push": ("Bash", {"command": "git push origin HEAD"}),
                 "agent": ("Agent", {"subagent_type": "general-purpose", "prompt": "x"}),
                 "test": ("Bash", {"command": "pytest"}), "look": ("Bash", {"command": "ls"}),
                 "explore": ("Agent", {"subagent_type": "Explore", "prompt": "x"})}
        return {name: self.hook("PreToolUse", tool_name=tool, tool_input=given) for name, (tool, given) in calls.items()}

    def test_a_hold_blocks_edit_publish_and_dispatch_every_time(self):
        self.post(CLAIM, {}, answer(self.hold(), lease_key=key("a")))
        for _ in range(2):
            results = self.tried()
            self.assertEqual({name: result.returncode for name, result in results.items()},
                             {"edit": 2, "push": 2, "agent": 2, "test": 0, "look": 0, "explore": 0})
            self.assertIn("action=ack_key", results["edit"].stderr)
            self.assertNotIn("whimwren_lk_", results["edit"].stderr)
        self.post(RENEW, {"action": "ack_key", "claim_id": ONE}, answer({**self.hold(), "confirmed": True}))
        self.assertEqual({result.returncode for result in self.tried().values()}, {0})

    def test_a_confirmed_claim_covers_only_its_own_files(self):
        self.post(CLAIM, {}, answer({**self.hold(TWO), "confirmed": True, "write_set": ["src/b.py"]}))
        self.post(CLAIM, {}, answer(self.hold(), lease_key=key("a")))
        results = self.tried()
        self.assertEqual((results["edit"].returncode, results["push"].returncode, results["agent"].returncode), (2, 0, 0))
        self.assertIn("action=ack_key", results["edit"].stderr)

    def test_a_move_is_not_recorded_as_ours_and_blocks_until_confirmed(self):
        moving = view(confirmed=True, expires_at=FAR, hard_deadline_at=FAR)
        self.post(TAKEOVER, {"claim_id": ONE}, answer(moving, lease_key=key("b"), key_status="confirm_to_move", confirm_by=FAR))
        self.assertFalse((self.project / ".whimwren" / "work-claim.json").exists())
        self.assertIn("action=ack_key", self.tried()["push"].stderr)
        self.post(RENEW, {"action": "ack_key", "claim_id": ONE}, answer(moving))
        self.assertEqual(self.tried()["push"].returncode, 0)

    def test_a_subagents_hold_stops_only_the_subagent(self):
        self.assertEqual(self.hook("PostToolUse", tool_name=CLAIM, tool_input={}, agent_id="agent-1", tool_use_id="toolu_1",
                                   tool_response=answer(self.hold(), lease_key=key("a"))).returncode, 0)
        push = {"tool_name": "Bash", "tool_input": {"command": "git push origin HEAD"}}
        edit = {"tool_name": "Edit", "tool_input": {"file_path": str(self.project / "src" / "a.py")}}
        # To the others it is no claim: said once for a push, and an edit of its files stays refused.
        for agent in ({}, {"agent_id": "agent-2"}):
            self.assertIn("No unique own-session", self.hook("PreToolUse", **edit, **agent).stderr)
        self.assertIn("no live work claim", self.hook("PreToolUse", **push).stderr)
        self.assertEqual(self.hook("PreToolUse", **push).returncode, 0)
        own = self.hook("PreToolUse", agent_id="agent-1", **push)
        self.assertEqual(own.returncode, 2)
        self.assertIn("action=ack_key", own.stderr)

    def test_a_subagents_hold_does_not_free_the_parents(self):
        self.post(CLAIM, {}, answer(self.hold(TWO, write_set=["src/b.py"]), lease_key=key("a")))
        self.assertEqual(self.hook("PostToolUse", tool_name=CLAIM, tool_input={}, agent_id="agent-1", tool_use_id="toolu_2",
                                   tool_response=answer(self.hold(), lease_key=key("b"))).returncode, 0)
        results = self.tried()
        for name in ("edit", "push", "agent"):
            self.assertIn(f"claim {TWO} is not yours", results[name].stderr)

    def test_a_subagents_hold_that_ran_out_stops_nobody_else(self):
        gone = "2020-01-01T00:00:00+00:00"
        for number, agent in enumerate(({"agent_id": "agent-1"}, {})):
            self.assertEqual(self.hook("PostToolUse", tool_name=CLAIM, tool_input={}, tool_use_id=f"toolu_{number}", **agent,
                                       tool_response=answer({**self.hold([ONE, TWO][number]), "confirm_by": gone, "expires_at": gone},
                                                            lease_key=key("a"))).returncode, 0)
            results = self.tried()
            if agent:
                self.assertNotIn("ended", results["push"].stderr)
                self.assertEqual({result.returncode for name, result in self.tried().items() if name != "edit"}, {0})
            else:  # its own: it must claim again
                self.assertIn("ended", results["push"].stderr)

    def test_an_older_guard_beside_this_one(self):
        """It writes a move that waits for its confirmation down as the asking session's own claim."""
        moving = view(confirmed=True, expires_at=FAR, hard_deadline_at=FAR)

        def older_guard(session: str) -> None:
            file = self.project / ".whimwren" / "work-claim.json"
            file.parent.mkdir(exist_ok=True)
            kept = {name: moving[name] for name in ("claim_id", "task_id", "context_key", "fence", "lease_version", "status",
                                                    "expires_at", "write_set")}
            file.write_text(json.dumps({"claims": {ONE: {**kept, "session_id": session}}}), encoding="utf-8")
        pending = {"confirm_by": FAR, "key_status": "confirm_to_move", "lease_key": key("b")}
        self.post(TAKEOVER, {"claim_id": ONE}, answer(moving, **pending))
        older_guard(SESSION)
        results = self.tried()
        self.assertEqual([results[name].returncode for name in ("edit", "push", "agent")], [2, 2, 2])
        self.post(RESUME, {}, {"status": "restored", "context_key": SCOPE, "active_work_claims": [moving]})
        self.assertEqual(self.tried()["edit"].returncode, 2)  # dropped: still not this session's
        # The holder's own session goes on as before.
        self.post(RENEW, {"action": "ack_key", "claim_id": ONE}, answer(moving))
        older_guard("another-session")
        self.assertEqual({result.returncode for result in self.tried().values()}, {0})
        moving["expires_at"] = "2020-01-01T00:00:00+00:00"  # it knows nothing of an extended lease either
        older_guard("another-session")
        self.assertEqual({result.returncode for result in self.tried().values()}, {0})
        self.post(CLAIM, {}, answer(self.hold(TWO, write_set=["src/b.py"]), lease_key=key("c")))
        self.assertEqual(self.tried()["push"].returncode, 0)
        moving["fence"] = 2
        older_guard("another-session")
        self.assertIn("action=ack_key", self.tried()["push"].stderr)  # what moved away confirms nothing here
        self.assertEqual(self.tried()["edit"].returncode, 2)
        (self.project / ".whimwren" / "work-claim.json").unlink()  # nor does it when its new holder released it
        self.assertIn("action=ack_key", self.tried()["push"].stderr)
        self.post(CLAIM, {}, answer(self.hold("33333333-3333-4333-8333-333333333333"), lease_key=key("d")))
        self.post(RENEW, {"action": "ack_key", "claim_id": "33333333-3333-4333-8333-333333333333"}, answer(
            {**self.hold("33333333-3333-4333-8333-333333333333"), "confirmed": True}))
        self.assertEqual(self.tried()["edit"].returncode, 0)  # claimed again: one claim covers the file

    def test_a_hold_still_blocks_when_the_own_file_cannot_be_written(self):
        (self.home / "tmp" / key_state.state_path(SESSION).parent.name).write_text("in the way", encoding="utf-8")
        self.post(CLAIM, {}, answer(self.hold(), lease_key=key("a")))
        self.assertIn("action=ack_key", self.tried()["edit"].stderr)
        self.assertIn("action=ack_key", self.tried()["push"].stderr)
        self.post(RENEW, {"action": "ack_key", "claim_id": ONE}, answer({**self.hold(), "confirmed": True}))
        self.assertEqual({result.returncode for result in self.tried().values()}, {0})

    def test_a_subagent_waits_for_its_parents_confirmation(self):
        self.post(CLAIM, {}, answer(self.hold(), lease_key=key("a")))
        self.assertEqual(self.hook("PreToolUse", agent_id="agent-1", tool_name="Bash",
                                   tool_input={"command": "git push origin HEAD"}).returncode, 2)

    def test_an_edit_outside_a_hold_is_told_to_confirm_first(self):
        self.post(CLAIM, {}, answer(self.hold(write_set=["src/b.py"]), lease_key=key("a")))
        self.assertIn("action=ack_key", self.tried()["edit"].stderr)

    def test_without_the_field_nothing_changes(self):
        self.post(CLAIM, {}, answer(view(expires_at=FAR, hard_deadline_at=FAR), lease_key=key("a")))
        self.assertEqual({result.returncode for result in self.tried().values()}, {0})

    def test_an_ended_own_claim_also_stops_dispatch(self):
        self.post(CLAIM, {}, answer(view(expires_at="2020-01-01T00:00:00+00:00")))
        results = self.tried()
        self.assertIn("ended", results["agent"].stderr)
        self.assertEqual(results["agent"].returncode, 2)

    def test_the_reminder_script_never_fails(self):
        for script in ("whimwren_key_reminder.py", "whimwren_key_restore.py", "whimwren_decision_reminder.py"):
            for text in ("", "[]", "{}", "not json", json.dumps(self.payload("PreCompact"))):
                with self.subTest(script=script, text=text):
                    result = subprocess.run([sys.executable, str(HOOKS / script)], input=text, text=True,
                                            capture_output=True, env=self.env)
                    self.assertEqual((result.returncode, result.stdout, result.stderr), (0, "", ""))

    def test_precompact_speaks_in_plain_text(self):
        self.post(CLAIM, {}, answer(view(expires_at=FAR, hard_deadline_at=FAR), lease_key=key("a")))
        result = self.hook("PreCompact", "whimwren_key_reminder.py")
        self.assertTrue(result.stdout.startswith("This session holds"))
        self.env["WHIMWREN_KEY_REMINDER"] = "off"
        self.assertEqual(self.hook("PreCompact", "whimwren_key_reminder.py").stdout, "")


# whimwren_decision_reminder.py: Owner decisions listed but not answered yet.
PLUGIN_TOOL = "mcp__plugin_whimwren_whimwren__"


def decision_ref(number: int, version: int = 1) -> str:
    return f"{number:08d}-1111-4111-8111-111111111111@{version}"


def decision_notice(*numbers, status: str = "for_information") -> dict:
    return {"status": status, "count": len(numbers),
            "items": [{"ref": decision_ref(number), "title": f"决定 {number}"} for number in numbers]}


class DecisionReminderTest(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        for patch in (mock.patch.object(tempfile, "tempdir", folder.name),
                      mock.patch.object(claim_guard, "uses_claims", return_value=True)):
            patch.start()
            self.addCleanup(patch.stop)

    def post(self, tool: str, body: dict, given: dict | None = None) -> None:
        decision_reminder.record({"hook_event_name": "PostToolUse", "session_id": "s1", "tool_name": PLUGIN_TOOL + tool,
                         "tool_input": given or {}, "tool_response": body})

    def say(self, event: str = "UserPromptSubmit", **more) -> str | None:
        return decision_reminder.reminder({"hook_event_name": event, "session_id": "s1", **more})

    def test_each_decision_is_said_once(self):
        self.assertIsNone(self.say())
        self.post("whimwren_session_resume", {"new_decisions": decision_notice(1, 2)})
        text = self.say()
        self.assertIn("决定 1", text)
        self.assertIn(decision_ref(2), text)
        self.assertIsNone(self.say())
        self.post("whimwren_work_renew", {"status": "committed", "new_decisions": decision_notice(3)})
        text = self.say()
        self.assertIn("决定 3", text)
        self.assertNotIn("决定 1", text)

    def test_all_open_ones_again_after_a_compaction(self):
        self.post("whimwren_session_resume", {"new_decisions": decision_notice(1)})
        self.say()
        self.assertIsNone(self.say("SessionStart", source="startup"))
        for _ in range(2):
            self.assertIn("After the lease key check", self.say("SessionStart", source="compact"))

    def test_subagents_are_told_and_the_parent_still_is(self):
        self.post("whimwren_session_resume", {"new_decisions": decision_notice(1)})
        self.assertIn("The holder of the claim answers them", self.say("SubagentStart"))
        self.assertIn("决定 1", self.say())

    def test_answered_decisions_are_dropped(self):
        self.post("whimwren_session_resume", {"new_decisions": decision_notice(1, 2, 3)})
        given = {"decision_answers": [{"decisions": [decision_ref(1)], "answer": "unrelated", "note": "x"}]}
        self.post("whimwren_work_renew", {"status": "error", "error_code": "decision_check_required"}, given)
        self.assertIn("决定 1", self.say("SubagentStart"))
        self.post("whimwren_work_renew", {"status": "committed", "new_decisions": decision_notice(2, status="answered")}, given)
        text = self.say("SubagentStart")
        self.assertNotIn("决定 1", text)
        self.assertNotIn("决定 2", text)
        self.assertIn("决定 3", text)

    def test_a_resume_adds_to_the_list(self):
        self.post("whimwren_session_resume", {"new_decisions": decision_notice(1)})
        self.post("whimwren_session_resume", {"new_decisions": decision_notice(2)})
        text = self.say()  # it names only the newest few, so the ones it leaves out stay open
        self.assertIn("决定 1", text)
        self.assertIn("决定 2", text)
        self.post("whimwren_session_resume", {"new_decisions": {"status": "unavailable"}})
        self.assertIn("决定 2", self.say("SubagentStart"))

    def test_a_long_list_is_cut(self):
        self.post("whimwren_work_claim", {"status": "committed", "new_decisions": decision_notice(*range(1, 41))})
        text = self.say()
        self.assertEqual(text.count("决定"), 5)
        self.assertIn("and 35 more", text)

    def test_nothing_in_a_project_without_claims_or_without_a_list(self):
        self.post("whimwren_session_resume", {"active_work_claims": []})
        self.assertIsNone(self.say())
        self.post("whimwren_session_resume", {"new_decisions": decision_notice(1)})
        with mock.patch.object(claim_guard, "uses_claims", return_value=False):
            self.assertIsNone(self.say())
        self.assertIsNotNone(self.say())


if __name__ == "__main__":
    unittest.main()
