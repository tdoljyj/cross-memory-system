# Whimwren plugin for Claude Code (private trial)

Private trial, not published (Task `67c97003`, plugin line S3). It carries:

- the Whimwren Skill (`skills/whimwren`), invoked as `/whimwren:whimwren` or picked up by its description;
- the Whimwren capture guard as a Stop hook: when the agent is about to stop with an
  Owner decision, a merged PR or a Whimwren write that has no record or checkpoint after
  it, the stop is blocked once with the reason (agent contract §3 and §5).

It adds no MCP server. Use the authorized connector you already added on claude.ai; it shows
up in Claude Code when you sign in with that account, and in Cowork and chat.

## Install

In Claude Code (local CLI or desktop app; cloud sessions do not install plugins):

```
/plugin marketplace add tdoljyj/cross-memory-system
/plugin install whimwren@whimwren-private
```

The repository is private, so Claude Code uses your git credentials for GitHub.
After an update on `main`, run `/plugin marketplace update whimwren-private` and then
`/plugin update whimwren@whimwren-private`.

In this repository the hook stays quiet: `.claude/settings.json` already runs the
same guard. Set `CLUED_CAPTURE_GUARD=off` to turn it off anywhere (the switch keeps the name of the
source script and changes with it).

## Moving from the old plugin

The plugin was installed as `clued@clued-private` before. Uninstall it once, then install the
new one: `/plugin uninstall clued@clued-private`, then the install command above.

## Maintaining

`skills/whimwren` and the two hook scripts are copies of the tracked sources
(`skills/whimwren`, `scripts/hooks/`). After changing a source, run
`python3 scripts/build_claude_code_plugin.py` and commit the copies; `--check` fails
when a copy is stale, and `tests/test_clued_components.py` runs it on every pull request.
`plugin.json` has no `version` on purpose: Claude Code versions the install by commit,
so `/plugin marketplace update whimwren-private` followed by `/plugin update whimwren@whimwren-private`
picks up every merged change.
