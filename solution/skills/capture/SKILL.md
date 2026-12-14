---
name: capture
description: How to record a project memory with Mnemos. Use when the person states a lasting decision, rule or convention ("from now on", "always", "never", "we use X"), corrects you or an earlier rule, when a failed command was fixed and the fix will matter again, or when a Mnemos hook asks you to decide what to keep.
---

# Capturing a memory with Mnemos

Mnemos keeps what this project agreed on, and why, and brings it back where it matters. Its hooks only *notice* things; **you decide** what is worth keeping and write it with the Mnemos tools:

- `mcp__plugin_mnemos_memory__remember`: save a new memory
- `mcp__plugin_mnemos_memory__recall`: check what already exists
- `mcp__plugin_mnemos_memory__update`, `__retire`, `__report_violation`: change, end, or report a broken rule

The tools are loaded on demand. If you can't see them, search for them by these names.

## 1. Is it worth keeping?

Keep it if it should still hold **in a future session**:
- a choice the team made, with a reason ("Dataverse for cases, not SharePoint lists")
- an always/never rule ("never edit `.portalconfig/`")
- a convention ("include the header with `{% include 'Header' %}`")
- a lesson from a failure whose fix will be needed again
- a known issue nobody has fixed yet

Don't keep:
- one-off instructions for this task ("use a smaller font here")
- your own guesses
- anything already in the code, the README or CLAUDE.md
- chat

When Mnemos asks and nothing is worth keeping, say so in one line and move on. Don't ask the person unless you really can't tell.

## 2. Write it well

- **One rule per memory**, as one imperative sentence: "Upload the portal with `pac pages upload --modelVersion 2`."
- **The why, only as given**, in `rationale`. A rule without a reason gets broken or kept too long, but an invented reason is worse: it looks like the person said it. Use the reason the person gave, in their terms, or the one a failure showed. **If they gave none, leave `rationale` out**: save the rule anyway, then ask them in one short question why it exists, and add their answer with `update`. Never fill it in from your own guess.
- **source.who:**
  - `user`: the person said it
  - `claude`: you proposed it and they agreed
  - `observed`: you learned it from what happened, e.g. a failure
- Add a short `quote` of the person's own words when there is one, at most one sentence. Never a transcript.
- **Never secrets:** no keys, tokens, passwords, connection strings or values from `.env`. Describe them instead: "the client secret from the vault". Mnemos removes what it recognises and tells you, but don't rely on that.

## 3. Scope it as narrowly as is true

Scope decides where the memory comes back, and nowhere else.

| The rule is about… | Use | Example |
|---|---|---|
| some files or folders | `scope.paths`: globs relative to the project root | `["site/web-templates/**"]`, `[".portalconfig/**"]` |
| a command | `scope.commands`: program and subcommands, no arguments | `["pac pages upload"]`, `["pac auth"]` |
| a kind of work the person asks for | `scope.tasks`: words they would use | `["deploy", "release"]` |
| truly everything in the project | `scope.global: true` | kept for very few rules; they load every session |

You can combine them; the memory comes back if any of them matches. Prefer `paths` or `commands` over `tasks`, and `tasks` over `global`.

The scope also decides where Mnemos writes the rule down. You choose the scope by what the rule means; Mnemos places it:
- `global` → the Mnemos section of `CLAUDE.md` (at most 15 rules, read in every session)
- `paths` → `.claude/rules/mnemos/<folder>.md`, which Claude Code loads when a matching file is read or edited. Teammates without Mnemos get it too.
- only `commands` or `tasks`, or `visibility: "local"` → no file; the hooks bring it back at the right moment

## 3b. Claude's instruction files

- **Don't edit the Mnemos section of `CLAUDE.md` or `.claude/rules/mnemos/` directly** (Mnemos refuses). Change the memory instead; the files follow.
- **If the person edited them by hand**, Mnemos keeps their version and asks you. Record each edit as a memory, keeping their wording and adding no reason they didn't give. Then call `mcp__plugin_mnemos_memory__render` with `{"accept_hand_edits": true}`.
- **The rest of `CLAUDE.md` and `.claude/rules/` are the person's own.** Mnemos only shows you their lines:
  - lines on the same subject as a memory you just saved
  - lines that point at a file or script that is gone

  You judge whether such a line agrees with the memory, contradicts it, or is outdated. Tell the person and propose the change (often: the rule as a memory, so it stays up to date, and their old line removed). **Edit their files only if they agree.**

## 4. Personal or shared?

- `visibility: "shared"` (default): team knowledge, committed with the project.
- `visibility: "local"`: the person's own account or email, a personal environment URL, a path on their machine. It stays on this machine and is never committed.

## 5. When does it end, and what does it depend on?

A memory should end when **the thing that made it true changes**, not just because time passed. Put that change in `until`; Mnemos checks it at every session start and after relevant commands, and expires the memory when it happens:

| The person says… | `until` |
|---|---|
| "until the redesign is merged" | `{"type":"branch_merged","value":"feature/redesign"}` |
| "until 1.4 is released" | `{"type":"tag_exists","value":"v1.4.0"}` |
| "while the old flow is still there" | `{"type":"file_absent","value":"flows/old.json"}` |
| "until the new config lands" | `{"type":"file_exists","value":"site/sitesettings.new.yml"}` |
| "until we move off React 17" | `{"type":"file_lacks","value":"package.json","pattern":"\"react\": \"^17"}` |
| "until the enhanced data model is on" | `{"type":"file_contains","value":"site/website.yml","pattern":"enhanced: true"}` |
| "during the audit, until Jan 31" (time really is the reason) | `{"type":"date","value":"2027-01-31"}` |

Also add **`anchors`**: what the memory depends on. If one disappears, Mnemos stops applying the memory and asks you to review it:
- `{"type":"path","value":"site/website.yml"}`: a file or folder
- `{"type":"npm_script","value":"deploy:pages"}`: a script in package.json
- `{"type":"text","value":"Webapi/contact/enabled","in":"site/sitesettings.yml"}`: a setting or config key in a file
- `{"type":"symbol","value":"fetchUser","in":"src/api"}`: a function or class

The folders in `scope.paths` and scripts in `npm run …` commands are checked without anchors.

**When Mnemos asks about a stale memory**, find out what replaced the missing thing (git log, the renamed script, the moved folder):
- the rule still holds under a new name: `update` the statement and anchors (it applies again by itself)
- it is still true as written: remove the missing anchor with `update`, then `restore`
- it seems to no longer hold: **don't retire it yourself.** Tell the person why you think so and propose retiring it; `retire` only after they agree. Until then it stays stale (not applied).

Never retire or forget a memory on your own: ending a memory is always the person's call.

## 6. Should Mnemos enforce it?

Only for a **checkable prohibition**: something a hook can recognise from a file path or a command line.

```json
"enforcement": { "level": "remind", "match": { "tool": "Edit|Write|MultiEdit", "path_glob": ".portalconfig/**" }, "block_after": 2 }
```

- `inform`: context only. Use it for anything that isn't a prohibition.
- `remind`: Mnemos stops the first matching action once. If the person really wants it, repeating the same action goes through and counts as a break. After `block_after` breaks it becomes `block`.
- `block`: every matching action is refused. Only the person can lift it. Changing or retiring a blocking rule asks them.
- For commands use `"tool": "Bash"` and a `command_regex`, e.g. `"^pac solution import\\b.*--force-overwrite"`.

## 7. Lessons from failures

Mnemos tells you when a command failed and then succeeded. It shows only facts: the exit code, the commands in between, and whether the arguments changed. **You know what actually fixed it.**

- Record only the step that fixed it, not the checks around it. If `pac pages list` only looked around and `pac auth create` fixed it, the lesson is about authenticating.
- **Phrase it as what to do before, so next time the failure never happens:** "Before `pac pages upload`, make sure an auth profile is active (`pac auth list`; if none, `pac auth create`)." Not "when the upload fails, run…", which only helps after it has failed again.
- Add `scope.tasks` with the words the person would use for that work ("upload", "deploy"), so the lesson comes back as soon as they ask, before any command runs.
- Use `kind: "lesson"`, `source.who: "observed"`, and `scope.commands` with the failing command's family.
- Not lessons: typos, network blips, a tool missing on this machine, a fix you aren't sure about.
- Don't hide failures: never add `; echo $?`, `|| true` or similar to a command. Mnemos learns from real exit codes.

Example:

```json
{"kind":"lesson","statement":"Before `pac pages upload` or `download`, check that an auth profile is active with `pac auth list`; if none is, run `pac auth create` first.","rationale":"Upload failed with 'No active authentication profile' and worked once a profile existed.","scope":{"commands":["pac pages upload","pac pages download"],"tasks":["upload","deploy","download"]},"source":{"who":"observed"}}
```

## 8. Duplicates and corrections

If `remember` answers `needs_decision`, read the similar memories and call again with exactly one of:
- `resolution.supersedes: [ids]`: the new rule replaces them. Use it for corrections like "paportal is deprecated, we use pac pages".
- `resolution.merge_into: id`: it's the same rule, refined.
- `resolution.force_new: true`: they really are different.

If the person says a remembered rule was broken ("I told you not to…"), call `report_violation` with what happened.

## 9. Tell the person

After recording, say in one line what you kept and where it applies: "Remembered: never edit `.portalconfig/` (stops the first attempt; blocks after 2 breaks)."
