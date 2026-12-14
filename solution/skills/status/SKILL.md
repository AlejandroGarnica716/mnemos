---
name: status
description: Explain what Mnemos remembers for this project and how it reaches Claude — or, for a file, folder, command or task, which rules apply there and why a rule did or didn't come back. Use when the person asks what Mnemos knows, where a rule lives, why a rule was (not) applied somewhere, or how to stop being asked to approve Mnemos tools.
argument-hint: "[path | command | task]"
---

# Mnemos status

Read-only. You report and explain; you change nothing.

## 1. Ask Mnemos

Call `mcp__plugin_mnemos_memory__status` (search for it by name if you can't see it).

- **No argument** ($ARGUMENTS is empty): call it with `{}`.
- **An argument** ($ARGUMENTS): decide what it is and pass it in the matching field:
  - a file or folder (it exists in the project, has a `/` or a file extension): `{"path": "..."}`
  - a shell command (starts with a program name: `pac pages upload …`, `npm run build`, `git push`): `{"command": "..."}`
  - words for a piece of work ("deploy the portal", "release"): `{"task": "..."}`
  - not sure: try `path`, then `command`.

## 2. Explain it in plain words

Don't paste the tool output; translate it.

**Overview (no argument)**, in this order, each a line or two:
1. **Where the memory lives**: the store folder, and why that folder.
2. **What it holds**: active rules, decisions, lessons, known issues; how many are shared with the team (committed) and how many are local to this machine (never committed).
3. **How they reach Claude**:
   - project-wide → the Mnemos section of `CLAUDE.md`, read every session
   - about some folders → `.claude/rules/mnemos/`, loaded when matching files are read
   - about commands or kinds of work, or local → hooks bring them at the right moment
4. **What is enforced**: rules that block actions or stop the first attempt.
5. **What waits**: stale memories, hand-edited files, and the "needs a look" count. If it isn't zero, mention that the person can run `/mnemos:review`. You can't start a review yourself.

**For a path, command or task**:
- List the memories that apply there, and for each, how it arrives: from a file Claude Code loads, through a hook, or enforced before the action runs.
- Mention the project-wide ones briefly.
- If something would apply but doesn't (stale or expired), say so and why. This is the usual answer to "why didn't the rule come back?"
- If nothing applies and the person expected a rule, suggest checking its scope with `recall` (for example, a glob that doesn't match this path).

## 3. If they ask about approval prompts

Mnemos never approves its own tools; Claude Code asks the first time each tool is used. To stop being asked, the person can allow all Mnemos tools themselves, in one of these files:

```json
{
  "permissions": {
    "allow": ["mcp__plugin_mnemos_memory__*"]
  }
}
```

- `.claude/settings.local.json` in the project: only for them, on this machine.
- `.claude/settings.json` in the project: committed, so it applies to everyone on the project. Claude Code ignores it until the folder is trusted.
- `~/.claude/settings.json`: for all their projects.

Explain the options; **don't add the rule yourself** unless the person explicitly asks you to. If they do, merge it into the existing `permissions.allow` list; don't replace the file. Changing or retiring a rule that blocks actions still asks them, even with this rule.
