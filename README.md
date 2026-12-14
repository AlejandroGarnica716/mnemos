# Mnemos: a project memory for Claude Code

Every Claude Code session starts from zero. You agree on something, explain why a habit exists, or say "leave that page alone until the redesign is merged", and the next session knows none of it.

Mnemos keeps those things. It remembers **what was agreed and why**, brings each rule back **where it applies**, notices when it **stops being true**, learns from commands that failed, and **blocks** a rule that keeps getting broken.

- [How it works](#how-it-works)
- [Install](#install)
- [Your first five minutes](#your-first-five-minutes)
- [Examples](#examples)
- [Skills](#skills)
- [Tools](#tools)
- [What is stored on your machine](#what-is-stored-on-your-machine)
- [What may be sent to Anthropic](#what-may-be-sent-to-anthropic)
- [Secrets and safety](#secrets-and-safety)
- [Settings](#settings)
- [Limitations](#limitations)

## How it works

You keep working as usual. Three parts share the job:

| Who | Does |
|---|---|
| **Mnemos watches** | Small scripts (hooks) notice moments worth keeping ("from now on...", a failed command that later worked), and check facts such as "does that file still exist?" |
| **Claude decides** | Claude judges whether it is a lasting rule, writes it down in one sentence with your reason, and chooses where it applies |
| **Mnemos remembers** | It stores the memory as a small file in your project, and brings it back at the right moment |

A memory applies to the whole project, to some folders, to a command, or to a kind of work (such as "deploy"). A rule about your web templates does not show up while you edit something else.

## Install

> **Tested on Windows only.** We don't know whether Mnemos works on macOS or Linux.

**You need**

- Claude Code (built and tested with version 2.1.346).
- [Node.js](https://nodejs.org), available as `node` in your terminal. Written for version 18 or later; only 18.18 has been tested. There is nothing to `npm install`.
- Git is optional, but rules that end "when a branch is merged" or "when a tag exists" need it.

**Install it** from inside Claude Code (version 2.1.275 or later):

```
/plugin install mnemos --marketplace AlejandroGarnica716/mnemos
```

**SSH not set up for GitHub?** The short `owner/repo` form above can then fail with an error such as `Host key verification failed`. Use the HTTPS address instead; it installs the same plugin:

```
/plugin install mnemos --marketplace https://github.com/AlejandroGarnica716/mnemos.git
```

Or in two steps (if SSH isn't set up, put the HTTPS address after `marketplace add`):

```
/plugin marketplace add AlejandroGarnica716/mnemos
/plugin install mnemos@mnemos
```

Restart Claude Code afterwards.

**Try it without installing**, from a clone of this repository (`try-plugin` is a bash script; it has only been run on Windows, in Git Bash):

```bash
git clone https://github.com/AlejandroGarnica716/mnemos.git
cd mnemos
./try-plugin ~/some-project
```

`try-plugin` starts Claude in your project with only Mnemos loaded. Or load it yourself with a full path: `claude --plugin-dir /full/path/to/mnemos/solution`.

## Your first five minutes

1. Open your project with Claude Code and say something lasting, with its reason:

   > From now on, use tabs in the web templates. Our export tool breaks on spaces.

2. Claude saves it. The first time it uses a Mnemos tool, **Claude Code asks your permission**. Mnemos never approves its own tools.
3. A `.mnemos/` folder appears in your project. Commit it, and your teammates get the same memory.
4. Start a new session and ask Claude to edit a web template. The rule is there, with the reason.

**Tired of the permission prompts?** You can allow all Mnemos tools yourself. Add this to `.claude/settings.local.json` (only you) or `.claude/settings.json` (everyone on the project; Claude Code ignores it until the folder is trusted), merging it with what is already there:

```json
{
  "permissions": {
    "allow": ["mcp__plugin_mnemos_memory__*"]
  }
}
```

## Examples

The commands below come from Power Platform projects, but Mnemos works with any project.

### Remember a decision, and why

> **You:** We decided to upload the portal with `--modelVersion 2`, because we moved to the enhanced data model.

Claude saves the decision, the reason, your name (from `git config user.name`) and the date. Next week you say "deploy the site", and it comes back before Claude runs anything.

If you give no reason, Mnemos does not make one up. The rule is saved without it, and Claude asks you why.

### A rule that ends by itself

> **You:** Don't touch the checkout pages until `feature/redesign` is merged.

Claude records the end condition. Once the branch is merged, Mnemos stops applying the rule and tells you. It works the same for "until v1.4 is released", "while the old flow file exists", or a plain date.

Mnemos also notices when the code moves. If a rule depends on a script or file that is gone, it stops applying the rule and asks what to do. It never deletes it for you.

### Learn from a failure

A command fails ("no active authentication profile"), Claude logs in, and the same command works. Mnemos notices (from the command name and exit code, not the error text) and asks Claude to write down the lesson. Next session, Claude sees it **before** running that command, so it doesn't fail the same way twice.

### Stop a rule being broken again

> **You:** Never edit files in `.portalconfig/`. They are generated and your changes get overwritten.

- The first time Claude tries, Mnemos **stops it once** and shows the rule and reason.
- If you really want the edit, Claude can repeat it. That counts as a break.
- After two breaks the rule **blocks** the action. Only you can lift it: changing or retiring a blocking rule always asks you first.

### Keep the instructions clean

> **You:** `pac paportal` is deprecated, we use `pac pages` now.

The old memory is replaced, not joined by a second one that contradicts it. Mnemos writes project-wide rules into a short section of `CLAUDE.md`, and folder rules into `.claude/rules/mnemos/`, and keeps both up to date. Your own lines in those files are never changed without your agreement. If one mentions a file that no longer exists, Claude tells you.

## Skills

| Skill | What it does | Who can start it |
|---|---|---|
| `/mnemos:review` | Goes through what needs attention: stale or duplicate rules, contradictions with your `CLAUDE.md`, rules with no reason, rules nobody uses. Claude recommends, you decide. | Only you |
| `/mnemos:status` | What Mnemos remembers and how it reaches Claude. Add a file, command or task to ask what applies there: `/mnemos:status site/web-templates/Header.html` | You or Claude |
| `/mnemos:capture` | The guide Claude follows to write a good memory. You rarely need to run it. | You or Claude |

**About review.** Nothing changes without your yes. For each finding you can fix it, skip it (it comes back next time) or say **keep as is** (it stays hidden until the rule or line it is about changes). When five or more things are waiting, Mnemos shows a one-line reminder at session start, at most once a week.

You can also just ask, in your own words: "What do you remember about deploying?" or "Why didn't the header rule come up?"

## Tools

Claude uses these for you; you don't call them yourself. They appear in permission prompts as `mcp__plugin_mnemos_memory__<name>`.

| Tool | What it does | Changes anything? |
|---|---|---|
| `remember` | Save a decision, rule, lesson or known issue | Yes |
| `recall` | Search the memory, including old and replaced rules | No |
| `update` | Change a memory's text, reason, scope or end condition | Yes |
| `retire` | End a memory, keeping its history. Only when you agree | Yes |
| `restore` | Bring back a retired, replaced, expired or stale memory | Yes |
| `report_violation` | Record that a rule was broken | Yes |
| `forget` | Delete a memory for good. Only when you ask | Yes |
| `render` | Rewrite the Mnemos parts of the instruction files after you edited them by hand | Yes |
| `review` | List what needs your attention | No |
| `keep` | Remember that you chose "keep as is" | Only that decision |
| `status` | Explain what is stored and what applies where | No |

## What is stored on your machine

| Place | What is in it | Committed to git? |
|---|---|---|
| `.mnemos/memories/` | One JSON file per shared memory | **Yes** |
| `.mnemos/local/` | Personal memories, same format | No |
| `.mnemos/state/` | Usage counts and session notes (below) | No |
| `.mnemos/meta.json`, `.mnemos/.gitignore` | Format version, and what to keep out of git | Yes |
| `CLAUDE.md` | Only the section between the `mnemos:start` and `mnemos:end` markers, at most 15 rules. The file is created if you have none | Yes |
| `.claude/rules/mnemos/` | Rules for specific folders | Yes |
| Claude Code's plugin data folder | Session notes before a project has any memory (the system temp folder if Claude Code gives none) | Not in your project |

**A memory holds** the rule, the reason, an optional short quote of what you said, the author's name (from `git config user.name`), dates, the session ID, where it applies, when it ends, the files or scripts it depends on, and a record of times it was broken (date, session ID, and a file path or command name).

A **command name** here means the program and its subcommands, such as `pac pages upload`, without its arguments. [DESIGN.md](docs/DESIGN.md) calls it the command family.

**`.mnemos/state/` holds:**

- how often and when each memory was shown;
- per session: which memories were shown, the command name and exit code of failed commands (and the names of commands run before they worked), which decision words Mnemos noticed (such as "from now on"), the file name and line number of instructions that need attention, the text of a rule that stopped applying, and scrambled fingerprints (hashes) of actions it stopped once;
- your "keep as is" choices, which outdated lines were already raised (as fingerprints), when a review reminder was last shown, and a log of Mnemos's own errors.

Session notes, in the project or in the plugin data folder, are deleted once they have not changed for 14 days. This happens when a new session starts with Mnemos installed. The other files in `state/` are kept.

**Not stored:** your conversation or messages (apart from a short quote saved with a memory), lines from your files, command output, or error messages.

Nothing is created in your project until the first memory is saved. Mnemos never writes to your Claude settings or permissions on its own. Read `.mnemos/` before committing it to a public repository.

**Uninstalling** the plugin leaves these files in place. Claude Code still reads the `CLAUDE.md` section and the rules files, so delete them too if you want the rules gone.

## What may be sent to Anthropic

Mnemos itself sends nothing anywhere. But it works by **adding text to Claude's context, and Claude Code sends that context to Anthropic**, like the rest of your session:

- memories, when they apply: the rule, the reason and, for some messages, who set it;
- the `CLAUDE.md` section and rules files;
- short notes from the hooks, which can include command names and file paths;
- answers from the Mnemos tools. `recall` and `review` can include quotes, author names, and lines from your own instruction files.

**Personal (`local`) memories are sent too.** "Local" means they are not committed, not that Claude never sees them.

Mnemos can also ask Claude to take one more step before it finishes (to decide what to keep). That uses a little of your Claude allowance.

## Secrets and safety

- **No network requests and no model calls of its own.** Mnemos has no dependencies and uses no other service. The only program it starts is `git`, found on your `PATH` (never inside the project folder), to read your user name and check branches and tags.
- **Secrets are filtered** from memories and session notes before they are written: common API keys and tokens, private keys, passwords in URLs, secret command arguments such as `--password`, `KEY=value` lines with secret-looking names, and long random strings. A memory that still looks like it holds a secret is refused.
- **The filter is not perfect.** It recognises formats. A password written in ordinary words can get through in a rule, reason or quote. A password given as a plain argument to a command Mnemos doesn't recognise (`mytool connect swordfish`) can be taken for part of the command's name. **Don't put secrets in your rules.**

## Settings

Optional, in `.mnemos/config.json`:

```json
{
  "render": false,
  "review_reminder": false
}
```

- `render: false` stops Mnemos writing to `CLAUDE.md` and `.claude/rules/`. Memories still arrive through hooks.
- `review_reminder: false` turns off the weekly reminder.

## Limitations

- **Tested on Windows only** (Windows 11, from Git Bash and PowerShell, Claude Code 2.1.346, Node 18.18). We don't know whether it works on macOS or Linux, or with other versions.
- **Spotting decisions works with English phrases.** In other languages, ask Claude to remember it.
- **Blocking is not a security boundary.** It catches edit tools and common shell ways of writing a file. A script that writes the file itself is not caught.
- **Duplicates are found by comparing words,** not meaning. Claude judges each candidate, and two rules worded very differently can be missed.
- **Usage is counted per machine.** "Not used" in a review means not used on yours.
- A lesson depends on Claude seeing the real result. A command written to hide its error (`... || true`) teaches nothing.

## Development

```bash
cd solution && node --test
```

The design, and what was verified in real Claude Code sessions, is in [docs/DESIGN.md](docs/DESIGN.md). Mnemos was built for Proxify's "Never say it twice" hackathon; the work log is in [.worklog/](.worklog/).

## License

[MIT](LICENSE) © 2026 Alejandro Garnica
