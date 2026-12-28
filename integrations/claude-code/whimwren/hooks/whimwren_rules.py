#!/usr/bin/env python3
"""Claude Code hooks for shared standing rules: the local half.

Design: docs/engineering/shared-rules-memory/README.md §4.1-§4.3.

* UserPromptSubmit: screen the Owner's words for a standing rule, keep the quote
  in ${CLAUDE_PLUGIN_DATA} (one plain-text file each), ask the agent to store it
  in Whimwren, hand unsettled ones to a new session, and check that the rules
  fetched by the plugin actually reached the context.
* PreToolUse (Write, Edit, MultiEdit, NotebookEdit): a rule must not stay only
  in this machine's memory files.
* Stop: whimwren_capture_guard.py calls stop_findings()/mark_reported().
* `whimwren_rules.py verify ...`: whether the Owner typed a sentence, from the
  session transcript.

This script never writes to Whimwren and never uses the network. Every error
lets the action through: it must not hold up the user's message or tool call.
Hooks of parallel sessions and subagents share these files: read-change-write runs
under a file lock, which is waited for briefly and then done without.

Switches (any set to "off"): WHIMWREN_RULES (all), WHIMWREN_RULES_CAPTURE,
WHIMWREN_RULES_DELIVERY, WHIMWREN_RULES_MEMORY_GUARD, WHIMWREN_RULES_STOP.
"""
from __future__ import annotations

import argparse
import bisect
import json
import os
import re
import sys
import tempfile
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import whimwren_capture_guard as guard  # noqa: E402  (the sibling copy in the plugin)

WORDS_FILE = HERE / "whimwren_rules_words.json"
CONTEXT_LIMIT = 9500  # the Host caps a hook's additional context at 10,000 characters
LOCK_WAIT = 2.0  # seconds; another hook holds a lock for milliseconds
BEIJING = timezone(timedelta(hours=8))

# --- screening ---------------------------------------------------------------

PASTED = re.compile(r'<pasted_content(\s+id="[^"]*"|)\s*>.*?(?:</pasted_content\1\s*>|\Z)', re.DOTALL)
HOST_TAGS = ("system-reminder", "task-notification", "agent-message", "cross-session-message",
             "teammate-message", "scheduled-task", "command-name", "command-message",
             "local-command-stdout", "local-command-stderr", "local-command-caveat",
             "bash-stdout", "bash-stderr", "ide_opened_file", "ide_selection", "side-sessions-event")
HOST_BLOCKS = [re.compile(rf"<{tag}(?![\w-])[^>]*?/>|<{tag}(?![\w-])[^>]*>.*?(?:</{tag}(?![\w-])[^>]*>|\Z)",
                          re.DOTALL) for tag in HOST_TAGS]
# A message that starts like this is the Host's or another session's, whole.
HOST_PREFIXES = ("[SCHEDULED TASK", "[Scheduled task", "Stop hook feedback", "This session is being continued",
                 "[Request interrupted", "Another Claude session sent", "Caveat: The messages below",
                 "Whimwren capture guard (")

SECRET_VALUE = r"A-Za-z0-9_\-+/=.!@#$%^&*"
BARE_VALUE = r"A-Za-z0-9_+=!@#$%^&*"
# Algorithm and protocol names (AES256GCM, PBKDF2-SHA256, ed25519-sk): never a value.
ALGORITHM = (r"(?:sha-?(?:1|224|256|384|512)|sha3-?(?:256|512)|md5|aes(?:-?(?:128|192|256))?|rsa(?:-?(?:2048|3072|4096))?"
             r"|pbkdf2|bcrypt|scrypt|argon2(?:id|i|d)?|hmac|(?:ssh-)?ed25519|ml-(?:kem|dsa)-?\d{2,4}|x25519|ecdsa|(?:es|rs|hs|ps)(?:256|384|512)"
             r"|oauth2(?:\.[01])?|tlsv?1(?:\.[0-3])?|p-?(?:256|384|521)|secp256[kr]1|chacha20|poly1305|fido2|sm[234])")
ALGORITHMS = rf"(?i:{ALGORITHM}(?:[-_/+]?(?:{ALGORITHM}|gcm|cbc|ctr|ecb|sk))*)"
SECRETS = re.compile(
    # A key prefix counts only where a word starts: "task-orchestrator-config" holds no "sk-" key.
    r"(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}"
    r"|AKIA[0-9A-Z]{16}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}"
    r"|sb_(?:secret|publishable)_[A-Za-z0-9_-]{10,}|sbp_[A-Za-z0-9]{20,}"
    r"|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}|(?i:bearer)\s+[A-Za-z0-9._~+/=-]{16,})"
    r"|-----BEGIN [A-Z ]*PRIVATE KEY-----"
    # Both this and the last branch start only where their run of characters starts: linear on long input.
    r"|(?<![a-z0-9+.-])[0-9+.-]*[a-z][a-z0-9+.-]*://[^/\s:@]+:[^/\s@]+@"
    r"|(?i:password|passwd|pwd|secret|token|api[ _-]?key|密码|口令|密钥|钥匙|令牌)\s*(?:是|为|=|:|：|is)\s*"
    rf"['\"]?[{SECRET_VALUE}]{{6,}}"
    # In Chinese the value often follows the word directly; then it needs 8 characters with both a
    # letter and a digit. Dates, algorithm names, file names and 8-digit record ids are not values.
    r"|(?:密码|口令|密钥|钥匙|令牌)\s*(?:(?:改成|改为|换成|换为|设为|设成)了?\s*)?['\"]?"
    r"(?![0-9a-f]{8}(?![0-9A-Za-z]))"
    rf"(?!{ALGORITHMS}(?![{BARE_VALUE}]))"
    rf"(?=[{BARE_VALUE}]*[0-9])(?=[{BARE_VALUE}]*[A-Za-z])[{BARE_VALUE}]{{8,}}(?![A-Za-z0-9_\-./\\:])"
    r"|(?<![A-Za-z0-9+_])(?=[A-Za-z0-9+_]*[a-z])(?=[A-Za-z0-9+_]*[A-Z])(?=[A-Za-z0-9+_]*[0-9])[A-Za-z0-9+_]{32,}"
)


# The wide screen, for what SECRETS lets pass. In a sentence with a key word, every run of ASCII that looks
# like a strong password is masked, however the sentence is worded; a weak one only where the words before it
# announce it, or as the old or new value of a change. Only the value is replaced, so the rule can be kept.
MASK = "[已隐去]"
MASK_NOTE = "原话里像密码的内容已隐去，写进 Whimwren 或本机记忆时都不要写值。"
KEY_WORD = re.compile(r"(?i)密码|口令|密钥|钥匙|令牌"
                      r"|(?<![A-Za-z0-9])(?:password|passwd|passcode|pwd|(?:secret|access|api)[ _-]?key|secret|token)s?"
                      r"(?![A-Za-z0-9])")
SENTENCE_END = re.compile(r"[。！？]|[.!?](?=\s)")
# A key word's line that ends like this has its value on the lines below.
LEADS_ON = re.compile(rf"(?i)(?:[:：=|]|如下|是|为|(?:```|~~~)\w{{0,12}}|{KEY_WORD.pattern[4:]})$")
FENCE = ("```", "~~~")
ITEM = re.compile(r"\s*(?:[-*+|]|\d{1,2}[.)、])")
TABLE_RULE = re.compile(r"[\s|:-]*")
# What opens a run and is not part of the value: quotes, brackets, emphasis, "->", a "password=" name.
OPENING = re.compile(r"(?i)(?:\*{1,3}|__|->|=>|[:=|'\"`(\[{<])*"
                     r"(?:-{0,2}[\w.-]{0,40}?(?:password|passwd|passcode|pwd|secret|token|key)s?[\w.-]{0,20}['\"]?[:=]['\"]?)?")
CLOSING = ".,;:?-/'\"`)]}>*_|"
# The words right before a weak value that announce it.
CUE = re.compile(r"(?i)(?:(?:是|为|成|用|叫|填|写|输入|改回?|换|设|定|默认)(?:了|这个|一个|新的){0,2}|如下|[:：=]|->|=>|→"
                 r"|(?<![a-z])(?:is|be|now|(?:is|was) still|(?:chang|set|reset|updat|rotat|switch)[a-z]{0,3} (?:it )?to))$")
# "change the password to X": the change word stands before the key word.
TO = re.compile(r"(?i)(?<![a-z])to$")
WRAPPING = " \t\r\n'\"“”‘’`「」『』（()[]【】<>《》*_|"
CUE_REACH, CUE_CHINESE = 48, 12  # how far after its key word a value can still be announced
# A weak value also stands right after a Chinese key word and ends the clause ("密码 X。"), or opens a clause
# that ends in the key word ("X 是数据库密码").
DIRECT = re.compile(r"[\s*_'\"“”‘’`「」|:：]*(?:(?:一律|统一|都|就)[\s'\"“”`「」]*)?")
CLAUSE_END = re.compile(r"[\s'\"”’`」』*_]*(?:[,.!?;，。！？；|]|$)")
# A run with a line of its own.
ALONE_BEFORE = re.compile(r"(?:^|\n)[\s'\"“”‘’`「」『』*_>|-]*$")
ALONE_AFTER = re.compile(r"[ \t\r]*(?:\n|$)")
PLAIN_KEYS = ("密码", "口令")  # after these a value is masked even when more words follow it
OPTION = re.compile(r"(?i)--[a-z-]*(?:password|passwd|passcode|pwd|secret|token|key)$")
USE = re.compile(r"(?i)(?:用|(?<![a-z])use)$")
NAMED_AFTER = re.compile(rf"(?i)\s*(?:是|当作?|作为|(?:is|as)(?![a-z]))[^,，。]{{0,24}}?(?:{KEY_WORD.pattern[4:]})[\s.。!！?？'\"」]*$")
# An English past participle (disabled) is no weak value, nor is a capitalized word after "use" (用 Bearer).
PARTICIPLE = re.compile(r"[a-z]+ed")
NAME = re.compile(r"[A-Z][a-z]+")
USED = re.compile(r"用(?:了|这个|一个|新的){0,2}$")
# "从 A 改成 B": only the run right after 从／由／from, and the run right after the change word.
QUOTE = r"['\"“”‘’`「」『』*_]{0,3}"
CHANGE = re.compile(
    rf"(?i)(?P<source>从|由|(?<![a-z])from(?![a-z]))\s{{0,8}}(?:之前的|原先的|原来的|旧的|(?:the )?old )?\s{{0,8}}{QUOTE}"
    rf"(?P<old>(?:(?!->|=>)[!-~]){{1,{257}}}?){QUOTE}\s{{0,8}}[，,]?\s{{0,8}}"
    r"(?P<link>[\u4e00-\u9fff]{0,4}?[改换变设][\u4e00-\u9fff]{0,3}?[成为到用](?:了)?(?:一个)?(?:新的)?|改用|换成?"
    rf"|-{{1,8}}>|=>|→|(?<![a-z])to(?![a-z]))\s{{0,8}}[:：]?\s{{0,8}}{QUOTE}(?P<new>[!-~]{{1,257}})")
# "从 cookie 换成 JWT token" changes what is used, not a value.
KEY_AFTER = re.compile(rf"(?i)[ \t]*(?:{KEY_WORD.pattern[4:]})")
CHANGE_VERB = re.compile(r"(?i)(?<![a-z])(?:chang|updat|reset|rotat|switch|set)")
VALUE = re.compile(r"[!-~]+")
# Dates and times, version numbers, file names, paths, algorithm names (and the product 1Password).
NOT_VALUE = re.compile(
    r"\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{4}"
    r"|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?"
    r"|v?\d+(?:\.\d+)+(?:-?(?:rc|alpha|beta)\.?\d*)?"
    r"|[\w./\\~:-]*\.(?i:txt|md|json|ya?ml|toml|ini|cfg|conf|ps1|sh|py|js|mjs|ts|sql|csv|log|env|pem|key|pub)"
    r"|(?:~|\.{1,2}|[A-Za-z]:)?[/\\](?:[\w.-]+[/\\])+[\w.-]*"
    rf"|https?://[^\s@?=#]+|{ALGORITHMS}|1Password(?:-[a-z]+)*")
ID_VALUE = re.compile(r"[0-9a-f]{8}(?:(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?")
LONG_RUN = 256  # a longer run is masked unexamined, so no run is examined over and over


def is_value(core: str, least: int) -> bool:
    """A record id is no value; eight digits alone may be a password."""
    return (len(core) >= least and not NOT_VALUE.fullmatch(core)
            and (core.isdigit() or not ID_VALUE.fullmatch(core)))


def key_blocks(text: str) -> list[tuple[int, int]]:
    """The runs of lines with a key word; a blank line, a list item, a heading or a fence starts another run."""
    blocks, start, at = [], 0, 0
    for line in text.split("\n"):
        if not line.strip() or ITEM.match(line) or line.lstrip().startswith(("#", *FENCE)):
            blocks.append((start, at))
            start = at
        at += len(line) + 1
    blocks.append((start, len(text)))
    return [(first, last) for first, last in blocks if KEY_WORD.search(text, first, last)]


def key_parts(text: str) -> list[tuple[int, int, int]]:
    """The sentences with a key word, each with the lines below that its line leads on to.

    The third number is where those lines begin (the end of the part when there are none).
    """
    lines = text.split("\n")
    starts = [0]
    for line in lines:
        starts.append(starts[-1] + len(line) + 1)
    parts, covered = [], 0
    for number, line in enumerate(lines):
        ends = [0] + [end.end() for end in SENTENCE_END.finditer(line)] + [len(line)]
        keyed = [(start, end) for start, end in zip(ends, ends[1:]) if KEY_WORD.search(line, start, end)]
        parts += [(starts[number] + start, starts[number] + end, starts[number] + end) for start, end in keyed]
        tail = line.rstrip(" \t\r*_」』】）)]'\"")
        if number < covered or not keyed:
            continue
        # A code block on the next line is led-on even without a lead marker: the block then belongs to this part.
        nxt = lines[number + 1].lstrip() if number + 1 < len(lines) else ""
        if not LEADS_ON.search(tail[-20:]) and not nxt.startswith(FENCE):
            continue
        fenced, last, listed = tail.rstrip("abcdefghijklmnopqrstuvwxyz").endswith(FENCE), number, None
        for below in range(number + 1, len(lines)):
            row = lines[below]
            if row.lstrip().startswith(FENCE):
                # Only a closing fence ends the run; an opening fence is part of it.
                if fenced:
                    break
                fenced = True
            elif not row.strip():
                if listed is not None and not fenced:
                    break
            elif listed is not None and not fenced and (bool(ITEM.match(row)) != listed or row.startswith("#")):
                break
            elif not TABLE_RULE.fullmatch(row):
                last = below
                listed = bool(ITEM.match(row)) if listed is None else listed
        covered = last
        parts.append((starts[number] + keyed[-1][0], starts[last] + len(lines[last]), starts[number + 1]))
    return parts


def announced(part: str, keys: list[int], start: int, end: int, change_at: int) -> bool:
    """Whether the words around a weak value at part[start:end] say that it is one."""
    before = bisect.bisect_right(keys, start)
    if before and start - keys[before - 1] <= CUE_REACH:
        key, gap = keys[before - 1], part[keys[before - 1]:start]
        said = gap.rstrip(WRAPPING)
        if (CUE.search(said) or (change_at < key and TO.search(said))) and (
                sum(ord(char) > 127 for char in said) <= CUE_CHINESE):
            return not (USED.search(said) and NAME.fullmatch(part, start, end))
        if ord(part[key - 1]) > 127 and DIRECT.fullmatch(gap) and (
                part.endswith(PLAIN_KEYS, 0, key) or CLAUSE_END.match(part, end)):
            return True
        if not gap.strip() and OPTION.search(part, max(0, key - CUE_REACH), key):
            return True
    opening = part[max(0, start - CUE_REACH):start].rstrip(WRAPPING)
    return (not opening or opening[-1] in ",，:：" or USE.search(opening) is not None) and (
        NAMED_AFTER.match(part[end:end + CUE_REACH]) is not None)


def runs(part: str):
    """Each run of ASCII without what wraps it: where it starts, where it ends, and the bare text."""
    for run in VALUE.finditer(part):
        start = run.start() + OPENING.match(run[0]).end()
        core = part[start:run.end()].rstrip(CLOSING)
        if core:
            yield start, run.end(), core


def strong_spans(block: str):
    """Where the strong values stand in lines that belong with a key word."""
    for start, end, core in runs(block):
        if len(core) > LONG_RUN or (is_value(core, 8) and re.search(r"[A-Za-z]", core) and re.search(r"[0-9]", core)):
            yield start, end


def value_spans(part: str, below: int):
    """Where the values stand in one part of the text that has a key word; its led-on lines begin at below."""
    yield from strong_spans(part)
    keys = [word.end() for word in KEY_WORD.finditer(part)]
    verb = CHANGE_VERB.search(part)
    change_at = verb.start() if verb else len(part)
    for start, end, core in runs(part):
        if not is_value(core, 6) or PARTICIPLE.fullmatch(core):
            continue
        alone = start >= below and ALONE_BEFORE.search(part, max(below - 1, start - CUE_REACH), start) and (
            ALONE_AFTER.match(part, end))
        if alone or announced(part, keys, start, start + len(core), change_at):
            yield start, end
    for change in CHANGE.finditer(part):
        link = change["link"]
        chinese = any(word in link for word in "改换变设")
        if (change["source"] == "由" and not chinese) or KEY_AFTER.match(part, change.end("new")):
            continue
        # A new value that starts with a key word ("password ...") no longer skips the whole change;
        # the old value is kept as typed only when it does not look like a password at all
        # (a bare word such as "session" is not; a value with digits or symbols is).
        old_core = change["old"].rstrip(CLOSING)
        if KEY_WORD.match(part, change.start("new")) and not (is_value(old_core, 6) and not old_core.isalpha()):
            continue
        # A bare "from env to vault" is ordinary English: without a change word, only a run of 6.
        least = 1 if chinese or change_at < change.start() else 6
        for name in ("old", "new"):
            core = change[name].rstrip(CLOSING)
            if core and is_value(core, least):
                yield change.span(name)


def mask(text: str) -> str:
    """The text with everything that looks like a password replaced by MASK."""
    spans = [(start + first, start + last) for start, end, below in key_parts(text)
             for first, last in value_spans(text[start:end], below - start)]
    spans += [(start + first, start + last) for start, end in key_blocks(text)
              for first, last in strong_spans(text[start:end])]
    spans.sort()
    pieces, end_of_last = [], 0
    for start, end in spans:
        if start >= end_of_last:
            pieces += [text[end_of_last:start], MASK]
        end_of_last = max(end_of_last, end)
    return "".join(pieces) + text[end_of_last:]


def owner_text(message: str) -> str:
    """The message without pasted text, Host reminders and notifications."""
    text = PASTED.sub(" ", message or "")
    for block in HOST_BLOCKS:
        text = block.sub(" ", text)
    text = text.strip()
    return "" if text.startswith(HOST_PREFIXES) else text


def looks_like_rule(text: str) -> bool:
    words = json.loads(WORDS_FILE.read_text(encoding="utf-8"))
    lowered = text.lower().replace("’", "'")
    for phrase in words.get("exclude", []):
        lowered = lowered.replace(phrase.lower(), " ")
    if any(word in lowered for word in words.get("zh", [])):
        return True
    return any(re.search(rf"(?<![a-z]){re.escape(word)}(?![a-z])", lowered) for word in words.get("en", []))


def norm(text: str) -> str:
    return " ".join((text or "").split())


# --- storage -----------------------------------------------------------------

def try_lock(handle) -> bool:
    try:
        if os.name == "nt":
            import msvcrt
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return False
    return True


@contextmanager
def locked(folder: Path, wait: float = LOCK_WAIT):
    """One writer at a time in `folder`. Yields whether the lock was got; without it the
    caller still goes on. Not reentrant. Closing the file releases it, also after a crash."""
    handle = None
    try:
        folder.mkdir(parents=True, exist_ok=True)
        handle = open(folder / ".lock", "a+b")
    except OSError:
        pass
    try:
        held, deadline = False, time.monotonic() + wait
        while handle is not None:
            held = try_lock(handle)
            if held or time.monotonic() >= deadline:
                break
            time.sleep(0.02)
        yield held
    finally:
        if handle is not None:
            handle.close()


def patiently(action):
    """Windows refuses, for a moment, to open or replace a file another process has open."""
    for _ in range(20):
        try:
            return action()
        except PermissionError:
            time.sleep(0.02)
    return action()


def write_atomic(path: Path, content: bytes) -> None:
    """Readers see the old file or the new one, never a part."""
    path.parent.mkdir(parents=True, exist_ok=True)
    draft = path.with_name(f"{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        draft.write_bytes(content)
        patiently(lambda: os.replace(draft, path))
    finally:
        try:
            draft.unlink()
        except OSError:
            pass

def one_line(value) -> str:
    return " ".join(str(value or "").splitlines())


def state_path(session: str) -> Path:
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", session or "unknown")
    return Path(tempfile.gettempdir()) / "whimwren-rules" / f"{safe}.json"


def load_state(session: str) -> dict:
    try:
        path = state_path(session)
        data = json.loads(patiently(lambda: path.read_text(encoding="utf-8")))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def save_state(session: str, state: dict) -> None:
    try:
        write_atomic(state_path(session), json.dumps(state).encode("utf-8"))
    except OSError:
        pass


def update_state(session: str, change):
    """Apply `change` to the session's state as it is now; returns what `change` returns."""
    with locked(state_path(session).parent):
        state = load_state(session)
        result = change(state)
        save_state(session, state)
    return result


def data_dir(session: str) -> Path:
    """${CLAUDE_PLUGIN_DATA}; a Stop hook run outside the plugin (this repository's own
    settings) finds it through what the prompt hook recorded for the session."""
    value = os.environ.get("CLAUDE_PLUGIN_DATA") or load_state(session).get("data")
    return Path(value) if value else Path.home() / ".whimwren" / "plugin-data"


class Retention:
    """One kept item: a quote of the Owner, or a local memory write made while offline."""

    def __init__(self, path: Path, head: dict, handled: list, text: str):
        self.path, self.head, self.handled, self.text = path, head, handled, text

    @property
    def rid(self) -> str:
        return self.path.stem

    @property
    def kind(self) -> str:
        return self.head.get("kind", "quote")

    def sessions(self) -> list:
        """(session, transcript) of the origin and of every session that was handed it."""
        pairs = [(self.head.get("session", ""), self.head.get("transcript", ""))]
        for item in self.handled:
            pair = (item.get("session", ""), item.get("transcript", ""))
            if pair not in pairs:
                pairs.append(pair)
        return pairs

    def involves(self, session: str) -> bool:
        return any(sid == session for sid, _ in self.sessions())

    def update(self, change) -> None:
        """Apply `change` to the file as it is now, not to this possibly old copy of it;
        a retention settled in the meantime stays deleted."""
        with locked(self.path.parent):
            fresh = read_retention(self.path)
            if fresh:
                change(fresh)
                fresh.save()
                self.head, self.handled = fresh.head, fresh.handled

    def hand_to(self, session: str, transcript: str) -> None:
        def add(item: Retention) -> None:
            if not item.involves(session):
                item.handled.append({"session": session, "transcript": transcript})

        if not self.involves(session):
            self.update(add)

    def save(self) -> None:
        lines = [f"{key}: {one_line(value)}" for key, value in self.head.items()]
        lines += ["handled: " + json.dumps(item, ensure_ascii=False) for item in self.handled]
        write_atomic(self.path, ("\n".join(lines) + "\n\n" + self.text).encode("utf-8"))

    def delete(self) -> None:
        with locked(self.path.parent):
            try:
                patiently(self.path.unlink)
            except OSError:
                pass


def read_retention(path: Path) -> Retention | None:
    try:
        raw = patiently(path.read_bytes).decode("utf-8", "replace")
    except OSError:
        return None
    header, _, text = raw.partition("\n\n")
    head, handled = {}, []
    for line in header.splitlines():
        key, _, value = line.partition(": ")
        if key == "handled":
            try:
                handled.append(json.loads(value))
            except ValueError:
                pass
        elif key:
            head[key.rstrip(":")] = value
    return Retention(path, head, handled, text) if "kind" in head else None


def retentions(data: Path) -> list:
    found = [read_retention(path) for path in (data / "rules").glob("*.txt")]
    return sorted((item for item in found if item), key=lambda item: (item.head.get("time", ""), item.rid))


def retain(data: Path, kind: str, session: str, transcript: str, text: str,
           prompt_id: str = "", target: str = "") -> Retention:
    with locked(data / "rules"):
        for item in retentions(data):
            if (item.kind, item.head.get("session"), item.head.get("prompt_id", ""), item.head.get("path", ""),
                    item.text) == (kind, session, prompt_id, target, text):
                return item
        head = {"kind": kind, "session": session, "prompt_id": prompt_id, "transcript": transcript,
                "time": datetime.now(BEIJING).isoformat(timespec="seconds"), "path": target}
        item = Retention(data / "rules" / f"{uuid.uuid4()}.txt", head, [], text)
        item.save()
        return item


# --- transcripts -------------------------------------------------------------

def read_text(path: str) -> str:
    try:
        return Path(path).read_text(encoding="utf-8", errors="replace") if path else ""
    except OSError:
        return ""


# The Host stops a hook after 30 seconds, and a stopped hook checks nothing: past this many
# seconds since the start, no further session or subagent transcript is opened.
STARTED = time.monotonic()
READ_SECONDS = 15


def out_of_time() -> bool:
    return time.monotonic() - STARTED > READ_SECONDS


# One hook run looks at the same session several times.
@lru_cache(maxsize=2)
def session_entries(transcript: str) -> list:
    if not transcript or not Path(transcript).is_file():
        return []
    return guard.load_session(Path(transcript))


@lru_cache(maxsize=2)
def tail_text(transcript: str) -> tuple:
    """(the end of the session's own transcript, whether its start was left out)"""
    try:
        return guard.tail_text(Path(transcript)) if transcript else ("", False)
    except OSError:
        return "", False


@lru_cache(maxsize=2)
def subagent_texts(transcript: str) -> list:
    try:
        return guard.subagent_texts(Path(transcript))
    except OSError:
        return []


def mentions(transcript: str, needle: str) -> bool:
    """A cheap look before parsing: does the session or a subagent of it hold `needle`?"""
    if not transcript:
        return False
    return needle in tail_text(transcript)[0] or any(needle in text for text in subagent_texts(transcript))


@lru_cache(maxsize=None)
def file_receipts(file: Path) -> tuple:
    """The committed record writes in one subagent transcript. Only the lines of those calls are parsed."""
    try:
        data = guard.tail_bytes(file)[0]
    except OSError:
        return ()
    names = [name.encode() for name in guard.RECORD_WRITE_TOOLS]
    if not any(name in data for name in names):
        return ()
    entries, calls = [], []
    for line in data.split(b"\n"):
        if any(name in line for name in names) or any(call in line for call in calls):
            for entry in guard.parse_entries(line.decode("utf-8", "replace")):
                entries.append(entry)
                calls += [str(block.get("id")).encode() for block in blocks(entry) if block.get("type") == "tool_use"]
    return tuple(committed_writes(entries))


def early_receipts(transcript: str, since: float | None = None):
    """(input, result text) of the subagents' committed record writes, the latest file first, when
    session_entries leaves some of them out. They only show that something was written: where
    they stand against the rest of the session is not known, so they are not merged into it.
    A file last written before `since` is skipped."""
    files = []
    try:
        for file in Path(transcript).with_suffix("").joinpath("subagents").glob("agent-*.jsonl"):
            info = file.stat()
            files.append((info.st_mtime, info.st_size, file))
    except (OSError, ValueError):
        pass
    if not files or not (tail_text(transcript)[1] or sum(size for _, size, _ in files) > guard.tail_limit()):
        return
    for changed, _, file in sorted(files, key=lambda item: item[0], reverse=True):
        if out_of_time() or (since is not None and changed < since):
            return
        yield from file_receipts(file)


def blocks(entry: dict) -> list:
    message = entry.get("message")
    content = message.get("content") if isinstance(message, dict) else None
    return [block for block in content if isinstance(block, dict)] if isinstance(content, list) else []


def is_whimwren_tool(name: str) -> bool:
    return name.rsplit("__", 1)[-1].lower().startswith("whimwren_")


def tool_results(entries: list):
    """(position, entry, tool name, input, result text, is_error) of every answered tool call."""
    calls = {}
    for pos, entry in enumerate(entries):
        for block in blocks(entry):
            if block.get("type") == "tool_use":
                calls[block.get("id")] = (str(block.get("name", "")), block.get("input") or {})
            elif block.get("type") == "tool_result" and block.get("tool_use_id") in calls:
                name, tool_input = calls[block.get("tool_use_id")]
                yield (pos, entry, name, tool_input, guard.result_text(block.get("content")),
                       bool(block.get("is_error")))


def committed_writes(entries: list):
    """(input, result text) of every committed Whimwren record write."""
    for _, _, name, tool_input, body, failed in tool_results(entries):
        if (is_whimwren_tool(name) and guard.tool_suffix(name) in guard.RECORD_WRITE_TOOLS
                and not failed and guard.result_status(body) == "committed"):
            yield tool_input, body


def candidates(transcript: str, prompt_id: str):
    """(raw text, verdict) of every entry that could be the message: verdict is
    "human", "not_human" or "unknown"."""
    for line in tail_text(transcript)[0].split("\n"):
        if prompt_id and prompt_id not in line and "queued_command" not in line:
            continue
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if not isinstance(entry, dict) or entry.get("isSidechain"):
            continue
        attachment = entry.get("attachment")
        if entry.get("type") == "user":
            if prompt_id and entry.get("promptId") != prompt_id:
                continue
            message = entry.get("message")
            text = guard.prompt_text(message.get("content")) if isinstance(message, dict) else None
            origin = entry.get("origin")
            human = (isinstance(origin, dict) and origin.get("kind") == "human" and not entry.get("isMeta")
                     and not entry.get("isCompactSummary"))
            if text is not None:
                # No origin at all says neither way: keep it, do not write it unasked. An entry
                # the Host marks as its own is not the Owner's, with or without an origin.
                hosted = entry.get("isMeta") or entry.get("isCompactSummary")
                yield text, "human" if human else "unknown" if origin is None and not hosted else "not_human"
        elif isinstance(attachment, dict) and attachment.get("type") == "queued_command":
            # A message typed while the agent was working.
            if prompt_id and entry.get("promptId") not in (None, prompt_id):
                continue
            text = attachment.get("prompt")
            text = text if isinstance(text, str) else guard.prompt_text(text)
            origin = attachment.get("origin") or entry.get("origin")
            kind = origin.get("kind") if isinstance(origin, dict) else None
            if text is not None:
                yield text, "unknown" if kind is None else "human" if kind == "human" else "not_human"


def check_source(transcript: str, prompt_id: str, quote: str) -> str:
    """"human" when the Owner typed the quote; "not_human" when the transcript shows the
    words came from elsewhere (or only from pasted text); "unknown" when it does not show."""
    wanted = norm(mask(quote))  # a kept quote is masked, so compare like with like
    if not wanted:
        return "unknown"
    seen = set()
    for raw, verdict in candidates(transcript, prompt_id):
        typed = wanted in norm(mask(owner_text(raw)))
        if not typed and wanted not in norm(mask(raw)):
            continue
        if verdict == "human" and not typed:
            verdict = "not_human"
        seen.add(verdict)
    text, partial = tail_text(transcript)
    first = re.search(r'"promptId"\s*:\s*"([^"]*)"', text)
    if partial and (not prompt_id or first is None or first[1] == prompt_id):
        # The message may begin in the part that was not read: do not call it someone else's.
        seen = {"unknown" if verdict == "not_human" else verdict for verdict in seen}
    for verdict in ("human", "unknown", "not_human"):
        if verdict in seen:
            return verdict
    return "unknown"


# --- settling ----------------------------------------------------------------

def settled_in(item: Retention, transcript: str, last_message: str = "") -> bool:
    """A committed receipt, or the agent's own mark, in one session."""
    if marked_or_written(item.rid, transcript, last_message):
        return True
    kept = guard.parse_time(item.head.get("time"))
    return any(item.rid in guard.input_text(tool_input) or item.rid in body
               for tool_input, body in early_receipts(transcript, kept))


def marked_or_written(rid: str, transcript: str, last_message: str) -> bool:
    """settled_in, from the part of the session that session_entries reads."""
    if rid not in last_message and not mentions(transcript, rid):
        return False
    entries = session_entries(transcript)
    for tool_input, body in committed_writes(entries):
        if rid in guard.input_text(tool_input) or rid in body:
            return True
    replies = [last_message]
    for entry in entries:
        if entry.get("type") == "assistant" and not entry.get("isSidechain"):
            replies += [str(block.get("text", "")) for block in blocks(entry) if block.get("type") == "text"]
    reads = [body for _, _, name, _, body, failed in tool_results(entries)
             if is_whimwren_tool(name) and not failed
             and guard.result_status(body) not in ("rejected", "failed", "conflict", "error")]
    mark = re.compile(rf"\[whimwren-rule\s+{re.escape(rid)}\s+(已有|一次性)\s*[：:]\s*([^\]\n]+)\]")
    for reply in replies:
        # A fenced or quoted copy of a mark is something the agent is showing, not saying.
        reply = re.sub(r"(?ms)^\s*(```|~~~).*?(?:^\s*\1\s*$|\Z)|^\s*>.*?$", "", reply or "")
        # So is one inside inline backticks; other code spans stay (a reason may name a command).
        reply = re.sub(r"(`+)[^\n]*?\1", lambda span: "" if "whimwren-rule" in span[0] else span[0], reply)
        for kind, value in mark.findall(reply):
            value = value.strip()
            if kind == "一次性" and value and not value.startswith("<"):
                return True
            if kind == "已有" and re.fullmatch(r"[0-9a-fA-F][0-9a-fA-F-]{7,}", value):
                if any(value in body for body in reads):
                    return True
    return False


def settle(items: list, current: tuple = ("", ""), last_message: str = "") -> list:
    """Delete the retentions that are settled. Returns (retention, verdict) for the others:
    the source verdict of a quote ("human" or "unknown"), "memory" for a memory write, or
    "unread" when there was no time left to read every session it was in.

    Session by session, the current one first: a long one takes seconds to read, and
    several retentions often share it."""
    sessions = {current[1]: current[0]} if current[0] else {}
    for item in items:
        sessions.update((transcript, session) for session, transcript in item.sessions() if transcript not in sessions)
    verdicts = {}
    for transcript, session in sessions.items():
        late = out_of_time()
        for item in items:
            here = transcript == item.head.get("transcript", "")
            if verdicts.get(item.rid) == "settled" or not (
                    here or session == current[0] or (session, transcript) in item.sessions()):
                continue
            if late:
                verdicts[item.rid] = "unread"
                continue
            if settled_in(item, transcript, last_message if session == current[0] else ""):
                verdicts[item.rid] = "settled"
            elif out_of_time():  # the search for its receipt may have stopped early
                verdicts[item.rid] = "unread"
            elif here and item.kind == "quote" and verdicts.get(item.rid) != "unread":
                verdict = check_source(transcript, item.head.get("prompt_id", ""), item.text)
                verdicts[item.rid] = "settled" if verdict == "not_human" else verdict
    left = []
    for item in items:
        verdict = verdicts.get(item.rid)
        if verdict == "settled":
            item.delete()
        else:
            left.append((item, verdict or ("unknown" if item.kind == "quote" else "memory")))
    return left


# --- delivery of the fetched rules -------------------------------------------

FINGERPRINT = re.compile(r"whimwren-rules:([A-Za-z0-9_-]{4,128})(\s*未变)?")


def rule_returns(entries: list):
    """(position, text) of what the plugin's hooks added and what the rules tool returned.
    The same words read from a file or a search do not count."""
    for pos, entry in enumerate(entries):
        attachment = entry.get("attachment")
        if (not entry.get("isSidechain") and isinstance(attachment, dict)
                and attachment.get("type") == "hook_additional_context"):
            content = attachment.get("content")
            for text in content if isinstance(content, list) else [content]:
                if isinstance(text, str):
                    yield pos, text
    for pos, entry, name, _, body, failed in tool_results(entries):
        if (entry.get("isSidechain") or failed or not is_whimwren_tool(name)
                or name.rsplit("__", 1)[-1].lower() != "whimwren_rules_brief"):
            continue
        output = guard.result_body(body).get("hookSpecificOutput")
        context = output.get("additionalContext") if isinstance(output, dict) else None
        yield pos, context if isinstance(context, str) else body


def missing_rules(entries: list) -> str | None:
    """None when the latest rules are in context, or when the part of a long session that was
    read cannot show it; otherwise a key naming this absence."""
    boundaries = [pos for pos, entry in enumerate(entries) if not entry.get("isSidechain")
                  and entry.get("type") == "system" and entry.get("subtype") == "compact_boundary"]
    if not boundaries:
        boundaries = [pos for pos, entry in enumerate(entries)
                      if not entry.get("isSidechain") and entry.get("isCompactSummary")]
    boundary = boundaries[-1] if boundaries else -1
    # What SessionStart fetches for a compaction is logged just before its boundary.
    start = boundary
    while start > 0 and (entries[start - 1].get("isSidechain")
                         or entries[start - 1].get("type") not in ("user", "assistant")):
        start -= 1
    latest, full = None, []
    for pos, text in sorted(rule_returns(entries), key=lambda item: item[0]):
        found = FINGERPRINT.findall(text)
        if found:
            latest, unchanged = found[-1]
            if not unchanged:
                full.append((pos, latest))
    if latest and any(fingerprint == latest and (pos > boundary or pos >= start and (
            entries[pos].get("attachment") or {}).get("hookEvent") == "SessionStart") for pos, fingerprint in full):
        return None
    if boundary < 0 and getattr(entries, "partial", False):
        return None
    # Named by the entry, not its position, which moves as the session grows.
    entry = entries[boundary] if boundaries else {}
    where = entry.get("uuid") or entry.get("timestamp") or boundary
    return f"{where}:{latest or 'none'}"


def connected(entries: list) -> bool:
    """Whether the latest Whimwren call or automatic fetch succeeded; none means no."""
    events = []
    for pos, _, name, _, body, failed in tool_results(entries):
        if is_whimwren_tool(name):
            events.append((pos, not failed or guard.result_status(body) is not None))
    for pos, entry in enumerate(entries):
        attachment = entry.get("attachment")
        if not isinstance(attachment, dict):
            continue
        kind, whole = str(attachment.get("type", "")), json.dumps(attachment, ensure_ascii=False)
        if kind == "hook_additional_context" and FINGERPRINT.search(whole):
            events.append((pos, True))
        elif kind in ("hook_non_blocking_error", "hook_cancelled") and re.search(
                r"whimwren_rules_brief|plugin:whimwren", whole):
            events.append((pos, False))
    return sorted(events)[-1][1] if events else False


# --- reminders ---------------------------------------------------------------

def command(data: Path, *args: str) -> str:
    parts = [f'"{Path(sys.executable).as_posix()}"', f'"{(HERE / "whimwren_rules.py").as_posix()}"', "verify",
             *args, f'--data "{data.as_posix()}"']
    return " ".join(parts)


def shown(text: str, limit: int) -> str:
    # A kept quote must not read as a delivery mark inside the hook's own context.
    text = norm(text).replace("whimwren-rules:", "whimwren-rules：")
    return text if len(text) <= limit else text[:limit] + "…（已截断，全文在留存文件里）"


HOW = (
    "处理办法（三选一，本轮做完）：\n"
    "1. 是长期规矩：先查 Whimwren 有没有同一条（含 type_fields.rule_ref 等于留存号的，include_history=true）。"
    "没有就新建；内容变了就更新（profile_fact 用 update，decision 用 whimwren_decision_supersede）；"
    "用户说不要了就归档。写之前先在回复里说一行要记什么。\n"
    "2. Whimwren 里已经是要求的样子：先读到那条记录，再在回复里写 [whimwren-rule <留存号> 已有：<记录号>]。\n"
    "3. 只管这一次：在回复里写 [whimwren-rule <留存号> 一次性：<理由>]。"
    "要撤的规矩从没存过也按这条，理由写“没有可撤的记录”。\n"
    "上面的方括号标记直接写在回复正文里，不要包反引号或代码块，包了不算。\n"
    "字段：个人偏好、对所有 agent 的用 profile_fact、scope: profile、fact_kind: preference；只管一个项目的用该项目的 "
    "decision，带 rationale。type_fields.constraint: true，type_fields.rule_ref: <留存号>；authority: user_explicit、"
    "user_confirmed: true、用户原话；source_refs: []，source_unavailable_reason 写原会话号和时间；"
    "幂等键 <原会话号>:rule-<留存号>:record。回执不是 committed 时，先按 rule_ref 查（include_history=true）："
    "查到就写“已有”标记，查不到改正请求后在键尾加序号重写。缺权限就说缺哪个，不改存别处。"
)


def mask_note(item: Retention) -> str:
    return MASK_NOTE if MASK in item.text else ""


def new_reminder(data: Path, item: Retention) -> str:
    return (f"Whimwren 长期规矩：用户这条消息像是长期规矩，原话已在本机留存，留存号 {item.rid}，"
            f"原会话号 {item.head.get('session')}，时间 {item.head.get('time')}。\n"
            f"先核对来源再写：运行 {command(data, item.rid)} ，输出 human 才写。{mask_note(item)}\n" + HOW)


def carried_entry(data: Path, item: Retention, verdict: str) -> str:
    head = item.head
    where = f"原会话号 {head.get('session')}，时间 {head.get('time')}"
    if verdict == "memory":
        return (f"- 留存号 {item.rid}（本机记忆类，{where}，文件 {head.get('path')}）。这是 agent 写的字，不是用户原话："
                f"对得上一条用户原话的，先运行 {command(data, '--session', head.get('session', ''), '--quote', '原话')} "
                "核来源，human 才按那句原话以 user_explicit 写；对不上或核不到的列给用户看，不冒充他的话。"
                f"写入内容：{shown(item.text, 500)}")
    if verdict == "human":
        return f"- 留存号 {item.rid}（用户原话，来源已核对为 human，{where}）：{shown(item.text, 700)}"
    return (f"- 留存号 {item.rid}（来源核不到，{where}）：不要补写，列给用户看。可再运行 {command(data, item.rid)} 核对。"
            f"内容：{shown(item.text, 300)}")


def carry(data: Path, session: str, transcript: str, skip: str, room: int) -> str:
    """The unsettled retentions handed to a new session."""
    head = ("Whimwren 长期规矩：本机还有没结清的留存，请一并处理。同一句话既有原话类又有本机记忆类的，只写一条，"
            "另一条记“已有”。跨会话补写按 user_explicit 写时，注明原会话号和时间。")
    lines, left, size = [], 0, len(head) + len(HOW) + 200
    owed = settle([item for item in retentions(data) if item.rid != skip], (session, transcript))
    # What the Owner is verified to have typed goes first, unverifiable quotes last: those
    # never settle by themselves and would otherwise fill the room for good. Oldest first
    # within each group.
    rank = {"human": 0, "memory": 1}
    for item, verdict in sorted(owed, key=lambda pair: rank.get(pair[1], 2)):
        text = carried_entry(data, item, verdict) + mask_note(item)
        if verdict == "unread" or size + len(text) > room:
            left += 1
            continue
        size += len(text) + 1
        lines.append(text)
        item.hand_to(session, transcript)
    if not lines and not left:
        return ""
    if left:
        lines.append(f"还有 {left} 条没列出，在 {(data / 'rules').as_posix()} 下。")
    return "\n".join([head, *lines] + ([] if skip else [HOW]))


NOT_KEPT = ("Whimwren 长期规矩：用户这条消息像是长期规矩，但本机留存失败，请本轮直接写进 Whimwren（先查有没有同一条，"
            "没有就新建；authority: user_explicit，引用用户原话）。没有留存号，下面与留存号有关的步骤略过。\n")


NOT_SCREENED = ("Whimwren 长期规矩：用户这条消息像是长期规矩，但密码识别出错，本机没有留存；要记请本轮直接写进 Whimwren，"
                "任何像密码的内容都不要写。")


MISSING = ("Whimwren 规矩还没取到（或压缩、清空、规矩变更后没有送达全文）。请现在自己调一次 whimwren_rules_brief 强制取全文，"
           "取到之前不要当作没有规矩；取不到就告诉用户。")


def switched_off(name: str) -> bool:
    return any(os.environ.get(key, "").lower() == "off" for key in ("WHIMWREN_RULES", f"WHIMWREN_RULES_{name}"))


# --- events ------------------------------------------------------------------

def note_missing(state: dict, key: str) -> bool:
    """Record that this absence of the rules was reported; False when it already was."""
    if key in state.get("missing", []):
        return False
    state["missing"] = state.get("missing", []) + [key]
    return True


def on_prompt(payload: dict) -> dict | None:
    session = str(payload.get("session_id") or "")
    transcript = str(payload.get("transcript_path") or "")
    prompt = str(payload.get("prompt") or "")
    data = data_dir(session)

    def begin(state: dict) -> bool:
        first = "carried" not in state
        state["data"], state["carried"] = str(data), True
        return first

    first_seen = update_state(session, begin)
    absent = None
    if not switched_off("DELIVERY"):  # before other sessions are read: only the last two stay in memory
        try:
            entries = session_entries(transcript)
            # On the first message the rules are being fetched right now: the Stop check covers it.
            if any(entry.get("type") == "assistant" for entry in entries):
                absent = missing_rules(entries)
        except Exception:
            pass
    parts, new_id = [], ""
    if not switched_off("CAPTURE"):
        try:
            text = owner_text(prompt)
            rule = bool(text) and looks_like_rule(text)
        except Exception:
            rule = False
        if rule:
            try:
                rule = not SECRETS.search(prompt)  # a definite key: neither kept nor mentioned
                text = mask(text) if rule else ""
            except Exception:  # treat it as a key, but say that nothing was kept
                rule = False
                parts.append(NOT_SCREENED)
        if rule:
            try:
                item = retain(data, "quote", session, transcript, text,
                              prompt_id=str(payload.get("prompt_id") or ""))
                new_id = item.rid
                parts.append(new_reminder(data, item))
            except Exception:  # still let the message through, but never lose the rule silently
                parts.append(NOT_KEPT + (MASK_NOTE if MASK in text else "") + HOW)
        if first_seen:
            try:
                text = carry(data, session, transcript, new_id, CONTEXT_LIMIT - sum(map(len, parts)) - 400)
                if text:
                    parts.append(text)
            except Exception:
                pass
    try:
        if absent and update_state(session, lambda state: note_missing(state, absent)):
            parts.append(MISSING)
    except Exception:
        pass
    if not parts:
        return None
    return {"hookSpecificOutput": {"hookEventName": "UserPromptSubmit",
                                   "additionalContext": "\n\n".join(parts)[:CONTEXT_LIMIT]}}


def stop_findings(payload: dict) -> list:
    """(key, message) for the capture guard: unsettled retentions of this session, and
    rules that never arrived. Settled retentions are deleted on the way."""
    session = str(payload.get("session_id") or "")
    transcript = str(payload.get("transcript_path") or "")
    if switched_off("STOP"):
        return []
    last = str(payload.get("last_assistant_message") or "")
    data = data_dir(session)
    found = []
    state = load_state(session)
    # Only where the prompt hook runs, which is where the rules are fetched. Before settling,
    # which may read other sessions, while this one is still in memory.
    absent = (missing_rules(session_entries(transcript))
              if state.get("carried") and not switched_off("DELIVERY") else None)
    for item, verdict in settle([item for item in retentions(data) if item.involves(session)],
                                (session, transcript), last):
        if verdict == "unread" or item.head.get("blocked"):
            continue
        rid = item.rid
        if verdict == "memory":
            what = f"本机记忆写入待补进 Whimwren（{item.head.get('path')}）：{shown(item.text, 120)}"
        else:
            what = f"长期规矩还没结清：“{shown(item.text, 120)}”"
        note = ("来源核不到，列给用户看，不要补写。" if verdict == "unknown" else "") + mask_note(item)
        found.append((f"rule:{rid}", (
            f"- {what}（留存号 {rid}，原会话号 {item.head.get('session')}）。{note}写进 Whimwren（type_fields.rule_ref: {rid}，"
            f"幂等键 {item.head.get('session')}:rule-{rid}:record），或在回复里写 [whimwren-rule {rid} 已有：<记录号>]、"
            f"[whimwren-rule {rid} 一次性：<理由>]（标记不要包反引号或代码块）。")))
    if absent and absent not in state.get("missing", []):
        found.append((f"rules-delivery:{absent}", "- " + MISSING))
    # A Stop that a hook already continued is not held again: where marking "blocked" cannot
    # be written, the session could otherwise never end. Settling above still happens.
    return [] if payload.get("stop_hook_active") else found


def mark_reported(payload: dict, keys: list) -> None:
    """The Stop hook blocked for these: each retention blocks only once."""
    session = str(payload.get("session_id") or "")
    data = data_dir(session)
    for key in keys:
        if key.startswith("rule:"):
            item = read_retention(data / "rules" / f"{key[5:]}.txt")
            if item:
                item.update(lambda fresh: fresh.head.update(blocked=session))
        elif key.startswith("rules-delivery:"):
            update_state(session, lambda state: note_missing(state, key.split(":", 1)[1]))


# --- local memory ------------------------------------------------------------

def normal_path(path: str) -> str:
    value = os.path.realpath(os.path.expanduser(path)).replace("\\", "/")
    return value.lower() if os.name == "nt" else value


def is_local_memory(path: str) -> bool:
    home = Path.home()
    roots = [str(home / ".claude")]
    if os.environ.get("CLAUDE_CONFIG_DIR"):
        roots.append(os.environ["CLAUDE_CONFIG_DIR"])
    target = normal_path(path)
    if target == normal_path(str(home / ".codex" / "AGENTS.md")):
        return True
    for root in roots:
        base = normal_path(root).rstrip("/")
        if target == normal_path(os.path.join(root, "CLAUDE.md")):
            return True
        if target.startswith(base + "/projects/"):
            parts = target[len(base + "/projects/"):].split("/")
            if len(parts) >= 3 and parts[1] == "memory":
                return True
    return False


def added_lines(tool: str, tool_input: dict, path: str) -> list:
    """The non-blank lines the call would add to the file."""
    old = read_text(path) if os.path.isfile(path) else ""
    if tool == "Write":
        new = str(tool_input.get("content") or "")
    elif tool in ("Edit", "MultiEdit"):
        edits = tool_input.get("edits") if tool == "MultiEdit" else [tool_input]
        new, before = old, []
        for edit in edits or []:
            source, target = str(edit.get("old_string") or ""), str(edit.get("new_string") or "")
            if source and source in new:
                new = new.replace(source, target, -1 if edit.get("replace_all") else 1)
            else:
                before.append(source)
                new += "\n" + target
        old += "\n" + "\n".join(before)
    else:
        new = str(tool_input.get("new_source") or "")
    have = {line.strip() for line in old.splitlines()}
    return [line.strip() for line in new.splitlines() if line.strip() and line.strip() not in have]


RECORD_ID = re.compile(r"(?<![0-9a-fA-F-])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
                       r"|(?:(?i:whimwren)|记录号?)\s*[:：#`（(]?\s*`?[0-9a-f]{8}(?![0-9a-zA-Z])")
NOT_A_RULE = re.compile(r"不是规矩\s*[：:，,（(—-]+\s*[^\s）)]{2,}")


def receipt_ids(value) -> set:
    """The record ids a receipt names; project and workspace ids are not record ids."""
    found = set()
    if isinstance(value, dict):
        for key, item in value.items():
            if key in ("id", "record_id") and isinstance(item, str) and len(item) >= 8:
                found.add(item)
            else:
                found |= receipt_ids(item)
    elif isinstance(value, list):
        for item in value:
            found |= receipt_ids(item)
    return found


def is_pointer(line: str) -> bool:
    """One short line naming the record that holds the rule."""
    return len(line) <= 300 and RECORD_ID.search(line) is not None


def has_receipt(writes: list, lines: list) -> bool:
    """Whether every one of these lines corresponds to one of the committed writes."""
    ids, stored = set(), []
    for tool_input, body in writes:
        ids |= receipt_ids(guard.result_body(body)) | receipt_ids({"record_id": tool_input.get("record_id")})
        stored.append(norm(guard.input_text(tool_input)))
    return all(any(record in line for record in ids)
               or (len(norm(line)) >= 8 and any(norm(line) in text for text in stored)) for line in lines)


def on_pretool(payload: dict) -> dict | None:
    if switched_off("MEMORY_GUARD"):
        return None
    tool = str(payload.get("tool_name") or "")
    tool_input = payload.get("tool_input")
    if tool not in ("Write", "Edit", "MultiEdit", "NotebookEdit") or not isinstance(tool_input, dict):
        return None
    path = str(tool_input.get("file_path") or tool_input.get("notebook_path") or "")
    if not path or not is_local_memory(path):
        return None
    lines = added_lines(tool, tool_input, path)
    # Line by line: a pointer passes itself, not what is written beside it. Lines with no
    # word in them (---) say nothing.
    owed = [line for line in lines if re.search(r"\w", line) and not is_pointer(line)]
    if not owed:
        return None
    if any(NOT_A_RULE.search(line) for line in lines):
        return None
    session = str(payload.get("session_id") or "")
    transcript = str(payload.get("transcript_path") or "")
    entries = session_entries(transcript)
    writes = list(committed_writes(entries))
    if has_receipt(writes, owed) or has_receipt([*writes, *early_receipts(transcript)], owed):
        return None
    if not connected(entries):
        text = "\n".join(lines)
        if SECRETS.search(text):
            return None
        try:
            item = retain(data_dir(session), "memory", session, transcript, mask(text), target=path)
        except Exception:  # let the write through, but say that nothing will remind anyone of it
            note = ("Whimwren 没连上：这次本机记忆写入放行，但记待补失败（本机留存写不进去或密码识别出错）。请告诉用户："
                    "这次写的内容只在本机记忆里，连上后要补写进 Whimwren。")
            return {"systemMessage": note,
                    "hookSpecificOutput": {"hookEventName": "PreToolUse", "additionalContext": note}}
        return {"hookSpecificOutput": {"hookEventName": "PreToolUse", "additionalContext": (
            f"Whimwren 没连上：这次本机记忆写入放行，已记为待补（留存号 {item.rid}）。连上后写进 Whimwren。{mask_note(item)}")}}
    return {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
            "permissionDecisionReason": (
                "长期规矩不能只写本机记忆，别的 agent 看不到。先用 whimwren_record_mutate 写进 Whimwren，"
                "本机只留一行指向（带记录号）。确实不是规矩的本机笔记，在内容里写明“不是规矩：<理由>”。")}}


# --- entry -------------------------------------------------------------------

def find_transcript(session: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_-]+", session or ""):
        return ""
    root = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
    found = sorted(root.glob(f"projects/*/{session}.jsonl"))
    return str(found[0]) if found else ""


def verify(argv: list) -> int:
    parser = argparse.ArgumentParser(prog="whimwren_rules.py verify",
                                     description="Did the Owner type it, according to the session transcript?")
    parser.add_argument("rule", nargs="?", help="retention id")
    parser.add_argument("--session")
    parser.add_argument("--quote")
    parser.add_argument("--transcript")
    parser.add_argument("--data")
    args = parser.parse_args(argv)
    session, quote, prompt_id, transcript = args.session or "", args.quote or "", "", args.transcript or ""
    if args.rule:
        data = Path(args.data) if args.data else data_dir(session)
        item = read_retention(data / "rules" / f"{Path(args.rule).name}.txt")
        if not item or (item.kind != "quote" and not quote):
            print("unknown：没有这条原话类留存；本机记忆类请用 --session 和 --quote 核对。")
            return 1
        session = item.head.get("session", "")
        if item.kind == "quote":
            quote, prompt_id = item.text, item.head.get("prompt_id", "")
            transcript = transcript or item.head.get("transcript", "")
    if not transcript or not Path(transcript).is_file():
        transcript = find_transcript(session)
    result = check_source(transcript, prompt_id, quote) if len(norm(quote)) >= 4 else "unknown"
    print(result + {"human": "：会话记录显示是用户打的字。", "not_human": "：不是用户打的字，不要按用户原话写。",
                    "unknown": "：会话记录里核不到，不要补写，列给用户看。"}[result])
    return 0 if result == "human" else 1


def main(argv: list | None = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    if argv[:1] == ["verify"]:
        return verify(argv[1:])
    if switched_off("ALL"):
        return 0
    try:
        payload = json.loads(sys.stdin.buffer.read().decode("utf-8", "replace"))
        handler = {"UserPromptSubmit": on_prompt, "PreToolUse": on_pretool}.get(payload.get("hook_event_name"))
        output = handler(payload) if handler else None
        if output:
            print(json.dumps(output, ensure_ascii=False))
    except Exception:  # never hold up the user's message or a tool call
        return 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
