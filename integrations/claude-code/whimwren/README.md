# Whimwren plugin for Claude Code (private trial)

Private trial, not published. This one plugin is all you need: it brings its own connection
to Whimwren (`https://whimwren.com/mcp?via=plugin`, no key in the plugin), the Whimwren Skill
(`skills/whimwren`, invoked as `/whimwren:whimwren` or picked up by its description) and the
automatic actions below. Design: `docs/engineering/shared-rules-memory/README.md`.

## Install

There is one Whimwren plugin, and its name is `whimwren`; new features are upgrades of it, never a
second plugin. If your claude.ai account already holds an uploaded `whimwren` (for example only the
Skill), do not run the commands below: upgrade that copy. Ask Claude to save this version over the
plugin already in your account, or replace the uploaded copy under Customize > Plugins on claude.ai.
Claude Code loads one plugin of a name; with both present, the uploaded copy was the one that loaded
when we tried it.

Otherwise, in Claude Code (local CLI or desktop app; cloud sessions do not install plugins):

```
/plugin marketplace add tdoljyj/cross-memory-system
/plugin install whimwren@whimwren-private
```

The repository is private, so Claude Code uses your git credentials for GitHub.

Then authorize the plugin's connection once, in the browser: run `/mcp`, choose
`plugin:whimwren:whimwren` and authenticate. The automatic actions never start a sign-in;
until you authorize, or after the sign-in expires, your messages go through as usual and
the fetch fails with a short notice.
After an update on `main`, run `/plugin marketplace update whimwren-private` and then
`/plugin update whimwren@whimwren-private`.

## What happens by itself

| When | What it does |
|---|---|
| You send a message | Fetches your standing rules (the server sends the full text once per session, then only a fingerprint until they change). If the message reads like a standing rule, its words are kept in the plugin's data directory and the agent is asked to store it in Whimwren (a message with a definite key is not kept; what only looks like a password is replaced by `[已隐去]` first; the screen guesses from the wording, so it can also hide a branch name or commit id in the same paragraph, and it can miss a password, such as a letters-only one in another sentence or with other words between it and the word "password", any one after a blank line, a weak value on its own line followed by punctuation or brackets, an account and a password on the same line, or a weak value inside a table row, which is then kept as typed (see docs/engineering/shared-rules-memory/README.md); do not send passwords in chat). A new session is handed what is still unsettled. |
| After `/clear` or compaction | Fetches the rules again, in full. |
| A subagent starts | Gives it the rules. |
| The agent writes a local memory file (`~/.claude/.../memory/`, `CLAUDE.md`, `~/.codex/AGENTS.md`) | Refuses a rule that would stay only on this machine; lines that point at a record, or say `不是规矩：<reason>`, pass. Offline, the write passes and is noted as owed. |
| The agent edits, publishes or spends in a project that uses work claims | The work-claim guard checks the recorded claim and its write set before the tool runs, records claim changes after Whimwren work tools, and states the claim rule at session start. A claim the service marks as not confirmed yet covers nothing: edits, publishing and handing out work under it are refused until its key is confirmed. In every other project it blocks nothing and says nothing about claiming. |
| A session holds a Whimwren claim | Reminds it, without ever showing the key: before a compaction, to copy the lease key into the summary; when a subagent starts, whose claim it is; once per lease, 30 minutes before it ends. |
| After compaction, while the session holds a claim | Gives this session its own lease key back from its own transcript and asks it to confirm the key first. The key is not written to any other file; Claude Code adds one more copy to that same transcript and, with `--output-format stream-json`, to the output of the program that started it. A fork or a subagent gets none. Where the key would go elsewhere, or that cannot be ruled out (debug mode, a remote session, a transcript others can read or that is synced), it only reminds. |
| Whimwren lists new Owner decisions, in a project that uses work claims | Repeats the unanswered ones once, again after compaction, and to subagents. It never blocks. |
| The agent resumes a Whimwren session | Adds an observed `client_report` to the resume call (a persistent random installation id in `~/.whimwren/`, the plugin Skill and plugin versions), so Whimwren can say when this installation's Skill or tool list is stale. It never blocks; on any error the resume runs unchanged. In a cloud session (`CLAUDE_CODE_REMOTE`) it changes nothing, because the session refuses a call whose arguments a hook changed, so no outdated-version notice is given there. |
| The agent is about to stop | Blocks once for an unsettled rule, or for an Owner decision, merged PR or Whimwren write with no record or checkpoint after it. |

The local scripts need Python 3.8+ (and `sh`, which on Windows comes with Git for Windows).
Without Python, a new session says once that automatic keeping is off; nothing else is
said and no message is held up. Fetching still works.

## Turning parts off

Set an environment variable to `off` (for example under `env` in `~/.claude/settings.json`):

| Variable | Turns off |
|---|---|
| `WHIMWREN_RULES` | All the local rule scripts (the four below). |
| `WHIMWREN_RULES_CAPTURE` | Keeping what you say and handing over unsettled items. |
| `WHIMWREN_RULES_DELIVERY` | The check that the fetched rules reached the context. |
| `WHIMWREN_RULES_MEMORY_GUARD` | The local memory file check. |
| `WHIMWREN_RULES_STOP` | The unsettled-rule check at stop. |
| `WHIMWREN_CAPTURE_GUARD` | The whole Stop hook. |
| `WHIMWREN_KEY_REMINDER` | The lease key reminders. |
| `WHIMWREN_KEY_RESTORE` | Giving the lease key back after compaction; the reminder stays. |
| `WHIMWREN_DECISION_REMINDER` | Repeating new Owner decisions. |
| `WHIMWREN_CLIENT_REPORT` | The client report added to resume (never added in a cloud session). |

**The work-claim guard has no environment variable.** It acts only in a project that uses work
claims, and there it cannot be switched off by a setting. For now that means a folder whose git
remote is the Whimwren repository; a fork, another repository or a folder without git is never
blocked or reminded. A repository registered for project hooks is only recorded (see below).

**Fetching has no environment variable.** It is the Host calling the plugin's connection, and
Claude Code has no switch for a single such action. To stop it: turn off
`plugin:whimwren:whimwren` in `/mcp` (this also removes the plugin's Whimwren tools),
disable the plugin with `/plugin`, or set `disableAllHooks` (every hook from everywhere).
Set `WHIMWREN_RULES_DELIVERY=off` too, or the script keeps asking for the missing rules.

In this repository the Stop hook and the work-claim guard of the plugin stay quiet:
`.claude/settings.json` already runs the same guards. The work-claim guard stays quiet only while
the repository's own copy is really registered for the same event and is not older than the
plugin's. The other actions run here as anywhere.

## Before you uninstall

Uninstalling the plugin **deletes its data directory**, and with it every kept rule that is not
yet in Whimwren. First let the agent settle them; the files are plain text under
`~/.claude/plugins/data/` (`rules/*.txt` of this plugin), and when no `rules/*.txt` file is left nothing is owed.

## If you already added a Whimwren connector

You will see two sets of Whimwren tools: your connector's and the plugin's. Both work, at the
cost of some context. Do not remove the old one yet: first authorize the plugin's connection
and check that it can both read and write, then remove the old one.

## Moving from the old plugin

The plugin was installed as `clued@clued-private` before. Uninstall it once, then install the
new one: `/plugin uninstall clued@clued-private`, then the install command above.

## Project hooks: record only

A project Owner can register a repository (host/owner/name) on the Whimwren board page and switch
recording on or off. A session resume brings the settings to this computer. In a registered
repository the guard works out what it would have refused, writes it down and lets every call pass:
nothing is printed and nothing is written into that repository. The Whimwren repository keeps its
blocks whatever the settings say. A computer that never received a setting behaves as before and
writes no files.

Everything is under `~/.whimwren/`:

| File | What it holds |
| --- | --- |
| `project-hooks.json` | The settings last received, per project. Offline sessions use it. |
| `observe-claims.json` | Claim results (no key) of sessions in recording repositories. |
| `hook-observe/<repository>.jsonl` | One line per finding. At 1 MB the file moves to `.jsonl.1`, replacing the older one. |

A line holds: Beijing time, session, agent, repository, project, check (`no_claim`, `write_set`,
`claim_state`, `publish`, `dispatch_spend`, `other_tree` for an editor changing a file of another
worktree or repository, `enforced` for a block in the Whimwren repository), reason code, tool name,
file paths inside the repository, the first 8 characters of the claim, whether the claim's project is
the repository's, and the plugin and guard versions. It never holds command text, file content or a
key. Nothing uploads these files.

Read the summary (counts per check with the latest lines) with:

```
python3 <plugin folder>/hooks/whimwren_work_claim_guard.py --observe-report
```

## Maintaining

`skills/whimwren` and the hook scripts are copies of the tracked sources
(`skills/whimwren`, `scripts/hooks/`). Merging to `main` publishes the plugin, so every pull request
that changes a source or a file here commits its change, runs this, and commits the result:

    git fetch origin main && git merge origin/main && python3 scripts/build_claude_code_plugin.py --release && node apps/whimwren-cloud/scripts/generate-agent-contract.mjs

On Windows write `python` for `python3`, and use Git Bash or PowerShell 7. If the merge stops on a
conflict, resolve it, commit, and run the same command again.

It takes `main` in, rebuilds the copies and raises `version` in `plugin.json` when anything changed.
The pull request checks refuse stale copies, and changed files under a version `main` already has; if
another pull request took the number first, run the same command again.

Before uploading the plugin to a claude.ai account, run `--release-check` on the merged commit.
An installed plugin is updated only when the version changes: `/plugin marketplace update whimwren-private`,
then `/plugin update whimwren@whimwren-private`.
