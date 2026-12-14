# Mnemos — Architecture and Technical Design

Mnemos gives Claude Code a project memory: it keeps what was agreed and why, notices when it stops being true, brings it back where it matters, learns from failures, keeps the instruction files clean, and blocks rules that keep getting broken.

Status: memory engine, MCP server, the delivery/enforcement hooks (jobs 3 and 6), the capture loop (jobs 1 and 4), the lifecycle checks (job 2), the instruction-file renderer (job 5), the `capture` skill and the person-facing `review` and `status` skills are built. The Claude Code behaviours it relies on were checked against the official docs and confirmed with experiments on Claude Code 2.1.346 on Windows (see §12). Mnemos has not been run on macOS or Linux.

---

## 1. The principle

Every feature of Mnemos follows one split of responsibilities:

| Role | Who | Does | Never does |
|---|---|---|---|
| **Observe** | Hooks (scripts run by Claude Code on events) | Record facts, match patterns, count, evaluate machine-checkable conditions, deliver stored knowledge, enforce a stored block | Interpret meaning, guess causes, invent rules |
| **Reason** | Claude (the model in the session) | Decide whether something is a decision, a lesson or noise; phrase it; choose its scope, end condition and enforcement; resolve conflicts | Hold knowledge between sessions |
| **Store** | Mnemos core (store + MCP server) | Validate, redact secrets, persist, detect overlaps, render instruction files | Decide what is true |

Two consequences shape the whole design:

1. **Reasoning is compiled into checks.** When Claude records "don't touch checkout until the redesign is merged", it also writes a machine-checkable end condition (`branch_merged: feature/redesign`). Later, a hook evaluates that condition: it observes a fact, it doesn't reason. The same goes for scopes (path globs, command families) and enforcement matches.
2. **Hooks ask, Claude answers.** When a hook sees something that *might* matter (a decision cue, a failure that later resolved, a stale reference), it doesn't conclude anything. It queues a *pending item* and, at the right moment, asks Claude to decide.

---

## 2. Claude Code building blocks (primer)

| Object | What it is | How Mnemos uses it |
|---|---|---|
| **Plugin** | A folder with `.claude-plugin/plugin.json`, loaded with `--plugin-dir` or installed from a marketplace | `solution/` is the Mnemos plugin |
| **Hook** | A command Claude Code runs on an event. Gets JSON on stdin (`session_id`, `transcript_path`, `cwd`, event fields), answers with JSON on stdout or an exit code | All observation, delivery and enforcement |
| `SessionStart` | Fires on startup, resume, `/clear`, compaction. Can add `additionalContext` | Lifecycle checks, render files, tell Claude what changed |
| `UserPromptSubmit` | Fires on every message the person sends. Gets `prompt`. Can add `additionalContext` | Spot decision/correction cues; retrieve by task |
| `PreToolUse` | Fires before a tool runs. Gets `tool_name`, `tool_input`. Can answer `permissionDecision: allow / deny / ask / defer` with a reason (shown to Claude on deny), and add `additionalContext` | Deliver the right rule at the right moment; block |
| `PostToolUse` | Fires after a tool succeeds. Gets `tool_response`. Can add context | Record successes, detect violations, notice edits to anchored files |
| `PostToolUseFailure` | Fires after a tool fails, instead of `PostToolUse`. Gets `error` (for Bash: `Exit code N` then stderr) and `is_interrupt` | Record open failures |
| `InstructionsLoaded` | Fires when an instruction file loads, with `reason` (`session_start`, `path_glob_match`, …) and the file | Know which rules Claude actually has (stats, "never delivered") |
| `Stop` | Fires when Claude is about to end its turn. Can answer `decision: block` with a `reason`, which makes Claude continue. Gets `stop_hook_active` and `last_assistant_message`; Claude Code caps it at 8 continuations in a row | Ask Claude to process pending items |
| **MCP server** | A process exposing typed tools to Claude, declared in the plugin's `.mcp.json` | Claude's only write path into the store (`remember`, …) |
| **Skill** | A `SKILL.md` with instructions Claude loads when relevant, also callable as `/mnemos:<name>` | Teaches Claude *how* to write good memories and review them |
| **`CLAUDE.md`** | Project instructions Claude Code always loads | One small Mnemos-managed section with project-wide rules |
| **`.claude/rules/*.md`** | Instruction files, found recursively. Without `paths:` they load at launch; with `paths:` they load only when Claude reads, writes or edits a matching file | Folder-scoped rules, delivered natively |

---

## 3. Architecture

```mermaid
flowchart LR
  subgraph CC[Claude Code session]
    U[Person] -->|prompt| C[Claude]
    C -->|tool calls| T[Tools: Bash, Edit, Write, Read]
  end

  subgraph OBS[Hooks — observe & deliver]
    H1[SessionStart]
    H2[UserPromptSubmit]
    H3[PreToolUse]
    H4[PostToolUse / Failure]
    H5[Stop]
  end

  subgraph CORE[Mnemos core — store]
    R[Redactor]
    S[(.mnemos/memories)]
    J[(.mnemos/state)]
    L[Lifecycle checker]
    M[Matcher]
    RN[Renderer]
  end

  MCP[MCP server "memory": remember, recall, …]
  SK[Skills: capture, review, status]

  U -.-> H2
  T -.-> H3
  T -.-> H4
  C -.-> H5
  H1 & H2 & H3 & H4 & H5 --> R --> J
  H1 --> L --> S
  H2 & H3 --> M --> S
  H1 & H2 & H3 & H5 -->|additionalContext / deny / block| C
  C -->|reason, then call| MCP --> R --> S
  SK -.guides.-> C
  S --> RN --> F1[CLAUDE.md managed block]
  RN --> F2[.claude/rules/mnemos/*.md]
```

### 3.1 Plugin layout (`solution/`)

```
solution/
  .claude-plugin/plugin.json     manifest
  hooks/hooks.json               hook registrations, all pointing at one entry script (built)
  hooks/mnemos-hook.mjs          hook entry: reads stdin JSON, dispatches on hook_event_name (built)
                                 (not in bin/: a plugin's bin/ is put on the Bash tool's PATH)
  .mcp.json                      declares the Mnemos MCP server
  mcp/server.mjs                 MCP server (stdio JSON-RPC, no dependencies)
  schema/memory.schema.json      the memory format as a JSON Schema (documentation; tests keep it in step with the code)
  lib/                           ── memory engine (built) ──
    paths.mjs                    project root, store location, Windows/macOS/Linux path handling
    redact.mjs                   the secret filter for memories, session state and the error log (§7)
    git.mjs                      finds git on PATH, never in the project folder
    ids.mjs                      memory ids
    schema.mjs                   model constants, normalisation, validation, lifecycle rules, migration
    scope.mjs                    path globs, command families, task keywords, scope matching
    store.mjs                    CRUD, status changes, supersede, violations, overlaps, local stats
    journal.mjs                  per-session state: what was delivered, which actions were stopped once
    deliver.mjs                  what to show, stop, pause or block at each hook event (§4.1)
    capture.mjs                  cue detection, failure records, pending items, the Stop ask (§4.1)
    lifecycle.mjs                end conditions and dependency checks: expire, flag stale, restore (job 2)
    render.mjs                   CLAUDE.md section and .claude/rules/mnemos/ files, hand-edit detection (job 5)
    instructions.mjs             the person's own instruction files: outdated references, related lines (job 5)
    similar.mjs                  do two instructions ask for the same behaviour (review only)
    review.mjs                   review findings (read-only), keep-as-is decisions and the weekly reminder (§8, Review and status)
  skills/                        ── built ──
    capture/SKILL.md             how to turn a moment into a good memory (Claude loads it when relevant)
    review/SKILL.md              /mnemos:review — the person goes through what needs attention; only they can start it
    status/SKILL.md              /mnemos:status — what Mnemos knows, and which rules apply at a path, command or task
  test/                          node:test suites: engine, hooks, MCP server, rendering, review
  LICENSE                        MIT (a copy of the one at the repository root)
```

**Runtime: Node ≥ 18, zero dependencies.** Plugins are not `npm install`-ed on load, so every file must run as shipped. JSON handling, globbing and the MCP protocol are small enough to write by hand. Node is a requirement stated in the README: without it neither the hooks nor the server start, and Mnemos cannot report that itself. It has only been run on Windows (Node 18.18). The plugin is judged on macOS/Linux, and we don't know whether it works there.

### 3.2 Project data (in the project that uses Mnemos)

```
<project>/
  .mnemos/
    meta.json               store format version
    memories/<id>.json      shared memories, one file each — committed, shared with the team, diff-friendly
    local/<id>.json         local memories (visibility "local"): personal facts, gitignored, never committed
    state/                  gitignored, local only: delivery stats (with the date this machine started counting), session journals, fingerprints of instruction lines already raised, review reminder dates and keep-as-is decisions, hook error log
    .gitignore              contains: local/, state/ and *.tmp (added to older stores before any local write)
    config.json             optional, committed: {"render": false} turns the instruction files off, {"review_reminder": false} the weekly reminder
  CLAUDE.md                 only the block between <!-- mnemos:start --> and <!-- mnemos:end --> is written by Mnemos
  .claude/rules/mnemos/     generated, one file per set of path globs, with paths: frontmatter
```

`.mnemos/memories/` is the **single source of truth**. `CLAUDE.md` and `.claude/rules/mnemos/` are *renderings* of it and are regenerated, never appended to (job 5, §8).

---

## 4. Components and responsibilities

### 4.1 Hooks (observe & deliver)

All hooks run `node ${CLAUDE_PLUGIN_ROOT}/hooks/mnemos-hook.mjs`. Every hook must be fast (target < 100 ms), never throw (a crash = exit 0 with no output, logged to `.mnemos/state/hook-errors.log`), and never write anything that hasn't passed the redactor.

**Built (jobs 3 and 6).** Decisions live in `lib/deliver.mjs` (pure functions, tested scenario by scenario in `test/hooks.test.mjs`); the entry script only reads the store, the session journal and stdin, and writes the answer. Rules it keeps:

- **Silent without a store.** In a project with no `.mnemos/` every hook exits with no output and creates nothing. Only a `remember` the person approved creates the store.
- **Never `allow`.** Hooks add context, `deny`, or `ask`; they never grant a permission.
- **One place per memory.** SessionStart: `scope.global`. UserPromptSubmit: `scope.tasks` (word forms: "deploying" matches *deploy*, "redeploy" does not), a command family named in the prompt (one-word families such as `pac` or `npm` too, unless the word is an everyday English word such as `node`, `make` or `find`), or a path named in the prompt. PreToolUse: `scope.paths` against the edited file (or files a shell command writes) relative to the project root, and `scope.commands` against **every** command of a chain (`cd site && pac pages upload`). Each memory at most once per session (again after `/clear` or compaction), at most 3 per message.
- **Enforcement at the moment of action** (decided 2026-12-14). A PreToolUse `additionalContext` does not stop the action it comes with, so a "reminder" would arrive after the rule was already broken. Instead:
  - `inform`: context only.
  - `remind` (with a match): the **first** matching action in a session is denied once with the rule and its reason (*"Stopped once by Mnemos…"*). If Claude repeats the same action (same file, or same command text) — because the person explicitly asked — it goes through, and `PostToolUse` records a break. At `block_after` breaks the rule escalates to `block`.
  - `block`: every matching action is denied, in every session, with who set the rule, when, why and how often it was broken.
- **The obvious ways around a block are closed.** A path rule also catches shell commands that write to the path (redirections, `tee`, `sed -i`, `rm`/`mv`/`cp`, PowerShell `Set-Content`/`Remove-Item`/…); reading stays allowed. This is pattern matching, not a sandbox: a script or program that writes the file itself is not caught. Edits to `.mnemos/` itself (edit tools or shell writes) are denied with a pointer to the Mnemos tools. And a Mnemos tool call that would weaken an active `block` rule (`retire`, `forget`, `update` of `enforcement` or `until`, `remember` superseding it) gets `permissionDecision: ask`, so Claude Code asks the person even if they allowed Mnemos tools (verified: §12).
- **What hooks write:** delivery counts (`state/stats.json`), the session journal (§7 lists its contents), and break evidence on the memory ("Edit of .portalconfig/manifest.yml after Mnemos stopped it once", or a command family only — never arguments).

**Built: the capture loop (jobs 1 and 4), decided 2026-12-14.**

- **Cues.** `UserPromptSubmit` looks for decision words ("from now on", "always", "never", "we decided", "let's go with", …) and correction words ("I told you", "that's wrong", "is deprecated", …) in the prose of the message (not in code, not in slash commands; "always"/"never" inside a question don't count). It queues a pending item with the cue words only, and adds a one-line nudge naming the `remember` tool and the `mnemos:capture` skill.
- **Failures.** `PostToolUseFailure` (Bash/PowerShell, not interrupts) opens a failure record: the command family that failed and its exit code, never the error text (§7). Each later successful command adds its families to the record's "in between" list (cd/echo and looking-around commands like ls/cat/head don't count). When the **same family** succeeds — also later in the same line, as in `pac auth create && pac pages upload` — the failure becomes a pending `failure_resolved` item (same arguments or not), and Claude gets a short heads-up.
- **Answers through the existing tools.** There is no separate tool for dismissing an item: Claude records with `remember` (`kind: lesson` for failures) or says nothing needs keeping. A successful Mnemos write closes the pending cue items; a `remember` of kind lesson/known_issue (or an `update`) also closes resolved failures.
- **Asked once at the end of the turn.** `Stop` returns `decision: block` with the unhandled items, each asked at most once and then dropped, so it can't loop.
- **Before a store exists**, session state goes to the plugin data folder (`CLAUDE_PLUGIN_DATA`), so the very first decision is caught without creating `.mnemos/`; it moves into `.mnemos/state/` once the store exists. Journal saves merge with what's on disk, because hooks of one session can run at the same time.
- **Lessons pause once.** A lesson or known issue reaches Claude together with the command it is about, too late to prevent the failure. So the first time in a session that such a memory matches an action and hasn't been shown yet (for example because the person's message named the task), the action is denied once with the memory (*"Paused once by Mnemos, to show what this project learned about pac pages upload…"*), along with any other memories for that command; it never pauses twice for the same memory.

**Every hook, as built:**

| Hook | Matcher | Observes | Delivers / acts |
|---|---|---|---|
| `SessionStart` | all sources | End conditions and dependencies (job 2), outdated lines in the person's instruction files | Expires or flags memories; re-renders files; delivers project-wide memories no file carries; a brief of what changed; the weekly review reminder to the person |
| `InstructionsLoaded` | — | Which rules files Claude Code loaded | Records delivery |
| `UserPromptSubmit` | — | Decision and correction cues | Queues a pending item with a one-line nudge; retrieves memories by task, command or path named in the message |
| `PreToolUse` | `Edit\|Write\|MultiEdit\|NotebookEdit\|Bash\|PowerShell\|mcp__plugin_mnemos_memory__.*` | The file path or command about to be used | Adds the matching memories; pauses or stops once; denies for `block`; `ask` before weakening a block rule |
| `PostToolUse` | same | Successful commands and edits | Records breaks (and escalates); resolves open failures; re-checks dependencies; closes pending items after a Mnemos write |
| `PostToolUseFailure` | `Bash\|PowerShell` | Command family and exit code | Opens a failure record |
| `Stop` | — | Pending items in the journal | Asks Claude once about the unhandled ones |

**Loop safety:** `Stop` asks about each pending item at most once and then drops it, answered or not.

### 4.2 Claude (reason)

Claude does every step that needs judgement, guided by the `capture` and `review` skills:

- Is this message a durable decision, a one-off instruction, or chat?
- What is the rule, in one imperative sentence? Why? Who said it?
- Where does it apply (paths, command families, tasks), as narrowly as is true?
- When does it end, expressed as a machine-checkable condition?
- Which files, symbols or scripts does it depend on (anchors)?
- Is it a checkable prohibition (candidate for enforcement)?
- Does it duplicate or contradict an existing memory, and which one wins?
- Did a resolved failure teach something, and what exactly was the fix?
- Is a stale memory still right, wrong, or in need of a rewrite?

Claude records memories as they come up (Claude Code asks permission for the tool unless the person allowed it), and Mnemos renders them into the instruction files without a further question. What needs the person's yes: changing their own instruction lines, retiring or deleting a memory, and weakening a blocking rule.

### 4.3 Mnemos core (store)

- **Store** — CRUD on `.mnemos/memories/*.json`, schema validation, IDs (`mn_<yyyymmdd>_<6 hex>`), atomic writes (temp file + rename), revisions with optimistic concurrency (`expectedRevision`), explicit status transitions.
- **Redactor** — the one chokepoint. Every string that reaches disk passes through it (see §7).
- **Matcher** — path globs (`**`, `*`, `?`) relative to the project root; command families; task keywords.
- **Lifecycle** — evaluates end conditions and anchors; returns facts, never decisions about meaning.
- **Conflicts** — on write, finds memories with overlapping scope and similar wording; returns them to Claude instead of guessing.
- **Renderer** (built) — writes the `CLAUDE.md` block (project-wide rules only, hard budget of 15 lines) and `.claude/rules/mnemos/*.md` (one file per path scope). Details under job 5 (§8).

### 4.4 MCP server (Claude's interface to the store)

**Names.** Plugin `mnemos`, marketplace `mnemos`, MCP server key `memory`. Claude Code registers the server as `plugin:mnemos:memory` and Claude sees each tool as `mcp__plugin_mnemos_memory__<tool>` (e.g. `mcp__plugin_mnemos_memory__remember`). Skills are `/mnemos:<skill>`. Skills and hook messages always give the full tool name, because plugin MCP tools are loaded on demand and Claude looks them up by name.

Built: `solution/.mcp.json` → `solution/mcp/server.mjs` (protocol, stdio) → `solution/mcp/tools.mjs` (definitions + handlers) → `solution/lib/store.mjs`. Each tool's description carries an example call; problems come back as tool results with `isError: true` and a hint saying how to fix the call.

| Tool | Status | Purpose |
|---|---|---|
| `remember` | built | Create a memory (`visibility: local` for personal facts; a shared memory holding an email address gets a note suggesting local). If similar memories exist, nothing is saved and the answer is `status: needs_decision` with candidates; Claude calls again with `resolution.supersedes: [ids]`, `resolution.merge_into: id` or `resolution.force_new: true`. For `who: user` the author defaults to the project's `git config user.name`. Reports which kinds of secret were redacted |
| `recall` | built | Find memories by id, text, path, command, task words, status and kind (default: active and stale). With an id, also shows recent history |
| `update` | built | Change statement, rationale, kind, scope, until, anchors or enforcement; optional `expected_revision` |
| `retire` | built | End a memory, with the reason. Only when the person said so or agreed: Claude never retires on its own (2026-12-14) |
| `restore` | built | Make a stale, expired, superseded or retired memory active again |
| `render` | built | Rewrite the Mnemos parts of the instruction files; `accept_hand_edits: true` after hand edits were recorded as memories |
| `report_violation` | built | Record a broken rule; a `remind` rule with a match escalates to `block` at `block_after` |
| `forget` | built | Delete a memory file; only with `person_confirmed: true` (otherwise `retire`) |
| `review` | built (2026-12-14) | Read-only. Everything that needs the person's attention, most urgent first, each with facts, why it matters and the options (§8, Review and status). `only` narrows it to some kinds |
| `keep` | built (2026-12-14) | Record that the person chose "keep as is" for review findings (by the finding's key); only with `person_confirmed: true`. Changes no memory and no file |
| `status` | built | Project root and why, store folder, counts, shared/local, blocking rules, where memories are rendered, the review count, unreadable files. With `path`, `command` or `task`: which memories apply there, how each reaches Claude, and which would apply but are stale or expired |

Annotations: `recall`, `review` and `status` are read-only; `forget` is destructive; nothing reaches the network. Every tool that changes a memory also re-renders the instruction files.

### 4.5 Skills

- **`capture`** (loaded by Claude when relevant, also `/mnemos:capture`): one rule per memory; imperative; always the *why*; narrowest true scope; convert time words into end conditions; add anchors; set enforcement only for checkable prohibitions; never include secrets or values from `.env`.
- **`review`** (`/mnemos:review`, built): the person's deliberate pass over what Mnemos holds. `disable-model-invocation: true`: only the person can start it (the skill's description is not in Claude's context and Claude Code blocks Claude from invoking it). Claude explains each finding, recommends one option after checking (git log, the files), and acts only on an explicit yes. See §8, Review and status.
- **`status`** (`/mnemos:status [path | command | task]`, built): explains what Mnemos knows and how it reaches Claude, or why a rule did or didn't apply somewhere. Claude may use it on its own ("why didn't the rule come back?"). Explains the opt-in allow rule (§4.7) and never adds it unless asked.

### 4.6 Project root (one rule for every component)

Claude Code tells hooks and MCP servers the project through `CLAUDE_PROJECT_DIR`, which is the folder Claude Code was **launched** in — a subfolder if the person started there (confirmed by experiment: launched in `special/`, the server got `…/special` as both `CLAUDE_PROJECT_DIR` and working folder). Using it as-is would create a second `.mnemos/` per subfolder.

So the memory engine, the MCP server and every hook call the same function, `resolveProjectRootInfo()` in `solution/lib/paths.mjs`, starting from `CLAUDE_PROJECT_DIR` (or the cwd):

1. **Existing store:** the nearest folder at or above the start that already holds `.mnemos/`. Searched no higher than the git root, and never the home folder or a drive root, so a stray `~/.mnemos` can't swallow every project.
2. **Git root:** else the nearest folder with `.git` (a folder, or a file in worktrees and submodules).
3. **Launch folder:** else the start folder itself.

The function also returns which rule applied (`existing_store`, `git_root`, `launch_dir`), so `/mnemos:status` can tell the person where memories live and why. A store inside the plugin installation (`CLAUDE_PLUGIN_ROOT` or the plugin's own folder) is always refused.

### 4.7 Permissions: transparent first use, opt-in allow rule

Mnemos never approves its own tools. No hook answers `allow` for Mnemos tools, and nothing writes permission rules unless the person asks.

- **First use.** When Claude first calls a Mnemos tool, Claude Code asks the person, as for any tool. In a headless `claude -p` run without a matching rule the call is denied and Claude is told: *"Claude requested permissions to use mcp__plugin_mnemos_memory__remember, but you haven't granted it yet."* (confirmed by experiment).
- **Opting in to a permanent rule.** The person can allow all Mnemos tools for a project with one entry (syntax verified against the permissions docs and by experiment):

  ```json
  {
    "permissions": {
      "allow": ["mcp__plugin_mnemos_memory__*"]
    }
  }
  ```

  | File | Shared? | Notes |
  |---|---|---|
  | `<project>/.claude/settings.json` | Committed, applies to everyone on the project | **Ignored until the folder is trusted**: Claude Code prints "Ignoring 1 permissions.allow entry from .claude/settings.json: this workspace has not been trusted" until someone runs Claude there interactively and accepts the trust dialog (confirmed by experiment) |
  | `<project>/.claude/settings.local.json` | Personal, usually gitignored | Applied without the trust step (confirmed by experiment) |

  Merge the entry into an existing `permissions.allow` list; don't replace the file. Per the docs, the bare server name `mcp__plugin_mnemos_memory` (no `__*`) also matches every tool of the server (not tested by us: the `__*` form is the one we confirmed), and an `mcp__` rule with a `(…)` specifier is skipped.
- **No setup command.** The person adds the entry, or asks Claude to; `/mnemos:status` explains how.

---

## 5. The memory object

Full definition: [`solution/schema/memory.schema.json`](../solution/schema/memory.schema.json), enforced by `solution/lib/schema.mjs`.

```json
{
  "schema_version": 1,
  "id": "mn_20261210_a1f3c9",
  "kind": "decision | rule | lesson | known_issue",
  "visibility": "shared | local",
  "statement": "Deploy the portal with `pac pages upload --modelVersion 2`.",
  "rationale": "The site uses the enhanced data model; version 1 uploads silently skip components.",
  "source": {
    "who": "user | claude | observed",
    "author": "git user.name if available",
    "when": "2026-12-10T21:40:00Z",
    "session": "<session_id>",
    "quote": "always upload with model version 2, we're on the enhanced data model"
  },
  "scope": {
    "global": false,
    "paths": ["site/**"],
    "commands": ["pac pages upload"],
    "tasks": ["deploy", "upload", "publish"]
  },
  "lifecycle": {
    "status": "active | stale | expired | superseded | retired",
    "status_reason": "release/1.4 merged",
    "until": { "type": "branch_merged | tag_exists | date | file_exists | file_absent | file_contains | file_lacks", "value": "feature/redesign", "pattern": "(file_contains / file_lacks only)" },
    "supersedes": [],
    "superseded_by": null
  },
  "anchors": [
    { "type": "path", "value": "site/website.yml" },
    { "type": "symbol", "value": "fetchUser", "in": "src/api" },
    { "type": "npm_script", "value": "deploy:pages" },
    { "type": "text", "value": "Webapi/contact/enabled", "in": "site/sitesettings.yml" }
  ],
  "enforcement": {
    "level": "inform | remind | block",
    "match": { "tool": "Bash", "command_regex": "^pac pages upload(?!.*--modelVersion 2)" },
    "block_after": 2,
    "violations": [{ "at": "...", "session": "...", "evidence": "..." }]
  },
  "revision": 3,
  "created_at": "2026-12-10T21:40:00Z",
  "updated_at": "2026-12-11T09:12:00Z",
  "history": [{ "rev": 1, "at": "...", "event": "created | updated | status_changed | superseded | violation | escalated | migrated", "reason": "...", "changes": ["scope"] }]
}
```

**Visibility** (decided 2026-12-14). `shared` memories are team knowledge in `.mnemos/memories/` and are committed. `local` memories are personal facts — "use my account ana@…", a personal environment URL, a path on this machine — in `.mnemos/local/`, which the store refuses to write unless `.mnemos/.gitignore` ignores it. Both are delivered the same way. Files written before the field existed read as shared.

**Versioning.** Three separate numbers:
- `schema_version` — the file format. Files are migrated on read; a file from a newer Mnemos is refused, never rewritten.
- `revision` — goes up by one on every change. Writers can pass `expectedRevision`; a mismatch is a conflict ("read it again"), so a hook and an MCP call can't silently overwrite each other.
- `history` — what changed, when and why (first entry plus the last 49). Git keeps the full file history on top.

**Lifecycle transitions** (anything else is refused): `active → stale | expired | superseded | retired`; `stale → active | expired | superseded | retired`; `expired → active | retired`; `superseded → active | retired`; `retired → active`. `superseded` is set only through `supersede(old, new)`, which links both memories.

**Limits** keep memories short and transcript-free: statement ≤ 500 characters, rationale ≤ 1000, quote ≤ 280, ≤ 20 items per list, ≤ 20 violations, ≤ 50 history entries.

**Delivery stats** (`delivered`, `last_delivered`, by layer) live in `.mnemos/state/stats.json`, not in the memory: counting every delivery would otherwise change committed files every session.

---

## 6. Retrieval in a future session

Knowledge comes back in layers, cheapest and broadest first, narrowest and most precise last. Each memory reaches Claude through **one** layer, chosen by its scope, so nothing is said twice.

| # | Layer | When | Mechanism | Holds |
|---|---|---|---|---|
| 1 | Always | Session start | `CLAUDE.md` managed block, loaded natively | Project-wide rules only (≤ 15 lines) |
| 2 | Changes | Session start | `SessionStart` `additionalContext` | What expired, what looks stale, pending items — not the rules themselves |
| 3 | By folder | When Claude works on matching files | `.claude/rules/mnemos/*.md` with `paths:` | Rules scoped to paths |
| 4 | By task | When the person asks for something | `UserPromptSubmit` keyword match on `scope.tasks` | Lessons and decisions about a kind of work (deploy, release, migrate) |
| 5 | By moment | Right before a tool call | `PreToolUse` match on path or command family | Command lessons, prohibitions, enforcement |
| 6 | On demand | When Claude wonders | `recall` | Anything, including retired history ("why did we stop doing X?") |

Budget rules: at most 3 memories per injection; each memory at most once per session (tracked in the journal, reset after `/clear` and compaction). With the renderer (job 5), layers 1 and 3 are native, and the hooks skip what those files carry. Layer 5 still carries path-scoped memories for shell writes, which load no rules file, and whenever a rendered file was edited by hand or rendering is off. SessionStart still carries project-wide memories beyond the 15-line budget.

---

## 7. Secrets: never kept

A secret in anything Mnemos keeps scores 0, so this is a hard design constraint, not a feature.

- **Two gates, one filter:** `redact.mjs` runs over every memory before it is written (`persist` in the store) and over the whole session journal every time it is saved, including the copy kept in the plugin data folder before a store exists. The hook error log is filtered too. The other state files hold only ids, counts, dates and hashes.
- **Don't copy what needn't be kept** (the filter only knows formats, so this is the stronger protection):
  - an instruction line that needs attention is recorded as file name and line number; hand edits as a count of new lines and the ids of changed memories;
  - a failed command is recorded as its family and exit code. No error text: a message can quote a password in a form no filter knows, and Claude has already seen it;
  - a command family ends at anything that could be a value: after words such as `login`, `password`, `token` or `key`, at unknown words after `auth`, at variables and symbols, at longer words with digits, and at anything the filter recognises.
- **What the session journal holds:** ids of memories shown, hashed action keys, cue words, command families, exit codes, file names and line numbers, and the statement of a stale memory. Failure records are keyed by the filtered family.
- **Filter, then shorten:** anything cut to a length limit is filtered first, so a cut secret can't slip past the patterns.
- **Cleanup:** every SessionStart deletes session journals untouched for 14 days, both in `.mnemos/state/sessions/` and in the plugin data folder (also for projects without a store).
- **Patterns:** the ones `./check` uses (Anthropic/OpenAI keys, GitHub/npm tokens, AWS keys, Slack tokens, private keys, `user:pass@` URLs, Bearer tokens), plus JWTs, secret-looking command-line flags, the values of secret-named environment variables, plus `KEY=value` / `"key": "value"` where the key name looks secret (`secret`, `token`, `password`, `pwd`, `apikey`, `connectionstring`, `clientsecret`), and long high-entropy strings; also Stripe and Google API keys, Azure client secrets, SAS signatures, and "password is …" followed by a value with a digit or symbol. Matches become `[redacted]`.
- **Minimise:** hooks are not registered for `Read`, and they keep no command output.
- **Power Platform specifics:** `pac auth create --clientSecret …` and `--password …` arguments are redacted by name before anything else runs.
- **Refuse, don't trust:** `remember` rejects input that still matches a secret pattern after redaction, and tells Claude why.
- **Tests:** fake secrets in every supported shape must come out redacted; `test/secrets.test.mjs` plants secrets in instruction files, commands and tool calls and searches every file Mnemos wrote.
- **Limits:** the filter recognises formats. A password written in ordinary words in a statement, reason or quote is not detected, and a plain positional argument to an unrecognised command can be taken for a subcommand.
- **What leaves the machine:** Mnemos makes no network requests. What it adds to Claude's context (memories, including local ones, instruction files, hook notes, tool answers) is sent to Anthropic by Claude Code with the rest of the session.
- **Running git:** always by the absolute path found on `PATH`, skipping relative entries and folders inside the project, because Windows would otherwise run a `git.exe` placed in the project.

---

## 8. The six jobs, end to end

Each job is shown as *observe → reason → store → retrieve*, with a Power Platform CLI (`pac`) scenario.

### Job 1 — Remember what was agreed, and why

> Session 1. Person: "From now on always upload the portal with `--modelVersion 2`, we moved to the enhanced data model."

| Step | Who | What happens |
|---|---|---|
| Observe | `UserPromptSubmit` | Cues "from now on", "always" → pending item `decision_cue` + nudge: "This may be a decision; if so, record it with `remember`." |
| Reason | Claude (`capture` skill) | It's durable. Statement, rationale ("enhanced data model"), who (person), quote, scope `commands: [pac pages upload]`, `tasks: [deploy, upload]`. Checkable → `enforcement: remind`, match `pac pages upload` without `--modelVersion 2`. |
| Store | MCP `remember` | Redacts, validates, saves `mn_…`, re-renders. Not global → not in `CLAUDE.md`. |
| Retrieve | Session 2 | Person: "deploy the site". `UserPromptSubmit` matches task "deploy" → the decision and its *why* come back. If Claude still types `pac pages upload --path site`, `PreToolUse` stops that first attempt once and shows the rule. |

If Claude forgot to record it in session 1, the `Stop` hook asks about the pending `decision_cue` before the turn ends.

### Job 2 — Know when a rule stops applying

**Built (2026-12-14)** in `lib/lifecycle.mjs`, run by `SessionStart` (full check) and by `PostToolUse` after edits and after shell commands that can change files, scripts, branches or tags (`git`, `npm`, `rm`, `mv`, `pac`, PowerShell equivalents; code search and git checks only when relevant). Two kinds of fact, two outcomes:

| Fact | Outcome | Why it's not a judgement |
|---|---|---|
| The end condition Claude wrote is met: `branch_merged`, `tag_exists`, `file_exists`, `file_absent`, `file_contains`, `file_lacks`, `date` | **expired**, with the fact as reason ("feature/redesign was merged into main") | Claude compiled "until the redesign is merged" into a check when it recorded the memory |
| Something it depends on is gone: an anchor (`path`, `npm_script`, `text` such as a config key in a file, `symbol`), all folders of its `scope.paths`, or the script of an `npm run <x>` command in its scope | **stale**: no longer delivered or enforced; a pending item asks Claude once to `update`, `retire` or `restore` it | Mnemos only says *what* is gone; whether the rule moved, ended or still holds is Claude's call |

- Prefer project changes over dates: the `capture` skill maps "until 1.4 ships" to `tag_exists`, "until we drop React 17" to `file_lacks` on `package.json`, and keeps `date` for when time itself is the reason.
- **Merged, as a fact:** the branch tip is in the default branch *and* either a merge commit brought it in or it was committed after the memory was made (a branch that merely starts at main is not "merged"); a deleted branch counts if a commit on the default branch names it. Otherwise "can't tell", and nothing happens.
- **Self-healing:** a memory Mnemos flagged stale becomes active again by itself when the dependency is back (switching branches, a revert). Memories made stale by anyone else are left alone.
- **No bouncing back:** `restore` refuses while a dependency is still missing or the end condition still holds, and says to `update` first.
- The session-start brief lists what expired, what is no longer applied, what applies again, and how many stale memories are still waiting for review.
- Cost: the session-start check spawns git only for memories with git conditions (about 0.7 s on Windows in the test project, mostly process start-up).

The original walkthrough:

**A. A rule with an end condition**

> Person: "Don't upload anything to the dev environment until the `release/1.4` branch is merged — the solution import is half done."

- **Reason:** Claude writes `until: { type: branch_merged, value: release/1.4 }`.
- **Observe (later):** `SessionStart` checks in git that `release/1.4` was merged into the default branch (fact) → condition met → status `expired`, with that fact in its history.
- **Retrieve:** the brief says "Expired: 'no uploads to dev until release/1.4 is merged' — the branch is merged." The rule disappears from every layer.

**B. An instruction gone stale because the code moved**

> An existing `CLAUDE.md` line: "Deploy with `npm run deploy:pages`." The script was removed from `package.json` last week.

- **Observe:** `SessionStart` reads the paths and `npm run` scripts named in the person's own instruction lines → `deploy:pages` doesn't exist → pending item `stale_instruction`.
- **Reason:** Claude looks at what replaced it (e.g. a `deploy` script calling `pac pages upload`) and proposes a fix to the person.
- **Store:** if the person agrees: the corrected rule is saved with `remember` and their old line is removed, not duplicated.

### Job 3 — Apply a rule only where it belongs

> Person: "In web templates, use `{% include %}` for the header snippet, never paste it."

- **Reason:** scope `paths: ["site/web-templates/**"]`.
- **Store:** rendered into `.claude/rules/mnemos/site-web-templates.md` with `paths: site/web-templates/**`.
- **Retrieve:** editing `site/web-templates/Header.webtemplate.source.html` → the rule loads (layer 3; `PreToolUse` as a backstop). Editing a Power Automate flow JSON or running `pac solution export` → nothing about templates appears.

Command-scoped example: "Export solutions unmanaged on the dev branch" has `commands: [pac solution export]` — it shows up only right before that command.

### Job 4 — Learn from what went wrong

> Session 1:
> 1. `pac pages upload --path ./site --modelVersion 2` → fails: "No active authentication profile".
> 2. `pac pages list` → succeeds (just checking).
> 3. `pac auth create --environment https://dev.example…` → succeeds.
> 4. `pac pages upload --path ./site --modelVersion 2` → succeeds.

| Step | Who | What happens |
|---|---|---|
| Observe | `PostToolUseFailure` | Opens failure `f1`: family `pac pages upload`, exit code. |
| Observe | `PostToolUse` | Step 2: family `pac pages list` ≠ → not linked. Step 3: different family → kept in the sequence. Step 4: same family → `f1` *possibly resolved*, with the commands in between attached. |
| Reason | Claude (asked by `Stop`) | "`pac pages upload` failed, then succeeded after `pac pages list`, `pac auth create`. Lesson?" → Claude knows `pages list` was only a check and the fix was authentication. |
| Store | MCP `remember` | Lesson: "`pac pages upload` needs an active auth profile; run `pac auth create`/`pac auth select` first." Scope `commands: [pac pages upload, pac pages download]`. Redacted: no URLs with credentials, no secrets. |
| Retrieve | Session 2 | Before `pac pages upload`, `PreToolUse` delivers the lesson; Claude runs `pac auth list` first. |

Rules: only the same command family can resolve a failure; no resolution → no lesson (at most a `known_issue`); Claude may answer "not a lesson" (typo, network); a correction from the person outranks any inference.

Second example: `pac pages upload --path .` fails because the path must be the site folder that holds `website.yml`. Resolved by `--path ./site` → same family, args changed → Claude records "point `--path` at the folder that contains `website.yml`", anchored to `site/website.yml` (so it goes stale if the site folder moves).

### Job 5 — Keep the instructions clean

> An old memory: "Upload the portal with `pac paportal upload`." Person, today: "`paportal` is deprecated, we use `pac pages` now."

- **Observe:** `UserPromptSubmit` → correction cue → pending item.
- **Reason:** Claude calls `remember` with the new rule. The store returns `needs_decision` with the old memory as an overlap (same command scope, similar wording). Claude decides: `supersedes: [old id]`.
- **Store:** old memory → `superseded`, linked to the new one. The renderer regenerates the `CLAUDE.md` block and rules files: the old line is *replaced*, not followed by a contradicting one.
- **Keep short:** the `CLAUDE.md` block has a hard budget; anything not project-wide moves to a scoped layer. `/mnemos:review` proposes retiring memories not used on this machine (extension: "retire instructions that never matter").

**Built (2026-12-14), as the person decided:**
- local memories stay with the hooks, never in shared files;
- hand edits inside the section are kept and turned into memories before it is rewritten;
- the person's own instructions are only flagged, never modified without their approval;
- rendering is on by default.

**Mnemos decides where a memory goes, from its scope, state and visibility only. Claude decides what it means.**

| Memory | Rendered to | Reaches Claude |
|---|---|---|
| active, shared, `scope.global` | `CLAUDE.md`, between `<!-- mnemos:start sha=… -->` and `<!-- mnemos:end -->`, at most 15 rules | natively at session start (SessionStart renders first, then Claude Code loads it: §12 row 10) |
| active, shared, `scope.paths` | `.claude/rules/mnemos/<slug>.md`, one file per set of globs, `paths:` frontmatter | natively when Claude reads, writes or edits a matching file |
| only `commands`/`tasks`, or `visibility: local`, or over the 15-line budget | nothing | hooks, as before |
| stale, expired, superseded, retired | removed from the files | — |

- **When.**
  - After every Mnemos write tool, in the MCP server.
  - At SessionStart, after the job 2 checks.
  - After a PostToolUse lifecycle change or an escalation to `block`.

  Files are written only when their content changes. Generated rules files whose scope is gone are deleted.
- **The person's text.**
  - Only the part between the markers is written; everything else in `CLAUDE.md` is never touched.
  - If there is no `CLAUDE.md`, one is created holding only the section, and it is deleted again if that section empties.
  - A file of the person's own in `.claude/rules/mnemos/` (one without Mnemos's generated line) is never touched.
- **Hidden bookkeeping.** An own-line comment carries the memory ids and a hash of the content. Own-line comments cost no context; inline ones would.
- **Hand edits.**
  - A hash mismatch means someone edited the file: Mnemos keeps it as it is, and while it is edited the hooks deliver its memories themselves.
  - A pending `hand_edited` item gives the number of lines no memory says and the ids of the memories whose line changed.
  - Claude records the edits (`remember`/`update`/`retire`, keeping the person's words), then calls the new `render` tool with `accept_hand_edits: true`.
  - A section whose end marker was deleted is never rewritten.
- **Said once.** Hooks skip what a file carries natively:
  - global memories in the section at SessionStart (counted as `via: claude_md`);
  - folder memories for edits and for paths named in a prompt.

  `InstructionsLoaded` records rules-file deliveries (`via: rules_file`). Shell writes, commands and tasks have no native trigger and stay with the hooks. Enforcement is unaffected.
- **Guard.** Edits to `.claude/rules/mnemos/`, and edits or writes that change the `CLAUDE.md` section, are denied with a pointer to the memory tools. Shell writes to `CLAUDE.md` can't be judged reliably; the hash catches them.
- **The person's own instructions**: `CLAUDE.md` outside the section, `.claude/CLAUDE.md`, `CLAUDE.local.md`, and `.claude/rules/**` except `mnemos/`.
  - At SessionStart, lines naming a backticked path, a Markdown link, an `@import` or an `npm run` script that no longer exists become `stale_instruction` items. Each is raised once per machine (`state/instructions.json`), at most 3 at a time.
  - To avoid false alarms, branch names (`feature/x`), MIME types, URLs and absolute paths are skipped.
  - When `remember` saves a memory, the person's lines on a similar subject are listed. Mnemos can't tell agreement from contradiction: Claude judges and proposes, and edits their file only if they agree.
- **Over budget.** More than 15 project-wide memories: the rest keep arriving at SessionStart, and an `over_budget` item asks Claude to narrow scopes.

### Job 6 — Stop a rule being broken again

> Person: "Never edit files in `.portalconfig/` — pac generates them and overwrites your changes."

- **Reason:** Claude records a prohibition: `enforcement: { level: remind, match: { tool: "Edit|Write|MultiEdit", path_glob: ".portalconfig/**" }, block_after: 2 }`. Claude set the policy; hooks only apply it.
- **Observe (break 1):** `PreToolUse` denies the first edit once, with the rule and its reason. Usually Claude stops there. If the person really wants it, Claude repeats the same edit; it goes through and `PostToolUse` records violation 1.
- **Observe (break 2):** the same happens again (or the person says "I told you not to touch .portalconfig" and Claude calls `report_violation`) → violation 2 → `block_after` reached → level becomes `block`.
- **Enforce (from then on):** `PreToolUse` returns `permissionDecision: deny` with the reason: *"Blocked by Mnemos: never edit `.portalconfig/` (set by the person on 2026-12-10: pac regenerates these files). Change the source and re-run `pac pages download` instead."* Claude can't get around it: shell writes to the folder are denied too, the memory files can't be edited directly, and retiring or relaxing the rule through the Mnemos tools makes Claude Code ask the person.

Commands work the same way: "never `pac solution import` with `--force-overwrite` into the shared dev environment" → `command_regex`, deny after repeated breaks.

### Review and status — the person's side of the six jobs (built 2026-12-14)

Not a seventh job. The hooks ask Claude about one thing at a time, once, while it works; what was let go, and slow problems no single moment shows (rules nobody uses, duplicates, rules without a reason), pile up. `/mnemos:review` is where the person deals with them on purpose; `/mnemos:status` makes the rest visible.

**Who does what.** Mnemos finds facts (`review` tool, read-only, `lib/review.mjs`; Claude may also call it on its own when the person asks about memory, unlike the `/mnemos:review` skill). Claude checks each one and recommends one option. The person decides; no answer means no change. Nothing is ever retired or deleted unless the person says so; this also holds for the hook questions (`stale_anchor`, `hand_edited`) since 2026-12-14.

| Finding | Fact Mnemos checks | Serves | Counts toward the reminder |
|---|---|---|---|
| `hand_edited` | Mnemos part of an instruction file edited by hand, or markers broken | job 5 | yes |
| `stale` | memory not applied: something it depends on is gone | job 2 | yes |
| `overlap` | two active memories that ask for the same behaviour, or pick a different value or choice for it (`lib/similar.mjs`); a shared folder, command or everyday words are not evidence, and rules for folders that never meet are left alone | jobs 1, 5 | yes |
| `instruction_overlap` | an active shared memory and a hand-written line about the same behaviour (same comparison) | job 5 | yes |
| `blocking` | rules at `block`, with their break history | job 6 | no (a check-in) |
| `no_reason` | a rule from the person or Claude with no rationale | job 1 | yes |
| `known_issue` | a known issue open 30+ days | job 4 | no |
| `unused` | active 30+ days and never delivered, or last delivered 60+ days ago — **on this machine**; enforced prohibitions are excluded (never triggering them means they work) | job 5 | yes |
| `outdated_instruction` | every hand-written line naming something gone, also lines already raised once | job 5 | yes |
| `placement` | project-wide rules over the 15-line budget, or project-wide rules that name a folder | jobs 3, 5 | yes |
| `ended` | memories that expired in the last 30 days | job 2 | no |

**Delivery is counted per machine.** `state/stats.json` is never committed, so a rule a teammate relies on can look unused here. The file records `since`, the day this machine started counting: on a fresh clone nothing is "unused" until 30 days of counting have passed. Findings say "not used on this machine".

**What counts as overlapping (stricter since 2026-12-14).** `remember` keeps its looser test, because Claude judges those matches on the spot. Review ignores words that only name where a rule applies, generic words and directive words, then needs most of what one rule asks to be in the other, or a different value or choice for the same thing. Mnemos compares words, not meaning (no model, no embeddings), so these are candidates: Claude judges intent, and says when two are unrelated. Two limits: duplicates worded with entirely different words are missed, and pairs like "double quotes in Liquid" / "single quotes in JavaScript" are still listed.

**Keep as is.** When the person explicitly chooses "keep as is", Claude calls `keep` with the finding's key. A key is a hash of the finding's kind and what it is about, as it is now: the memories' ids and revisions, the text of the hand-written line (not its line number), or the Mnemos part of a hand-edited file. So the finding stays out of reviews, the reminder count and the status count until that changes, with no new lifecycle state and nothing written to the memory. Decisions live in `state/review.json`: **per machine**, not committed, so a teammate still sees the finding. "Skip", "later" or no answer records nothing. A kept hand edit or over-budget finding is also not asked about by the Stop hook in later sessions. There is no undo command; removing the entry from `review.json` brings the finding back.

**The weekly reminder.** At a fresh session start (not resume, `/clear` or compaction), when 5 or more counted findings wait, the hook shows the person one line through `systemMessage`: *"Mnemos: 6 things in the project memory could use a look. Run /mnemos:review when convenient (this reminder won't repeat this week)."* Claude is not told, so it doesn't interrupt the work. Showing it counts as that week's reminder, so ignoring or dismissing it means it doesn't come back for 7 days; running a review resets the 7 days too (`state/review.json`). Off with `.mnemos/config.json` `{"review_reminder": false}`.

**No double asking.** When the review tool runs, pending `stale_anchor`, `stale_instruction`, `hand_edited` and `over_budget` items count as asked, so the Stop hook doesn't raise them. This also holds for a narrowed review (2026-12-14): in a real run an overlap-only review was followed by the Stop question about a stale memory, and Claude tried to update it without being asked (the permission prompt stopped it). They still appear in a full review.

**Status at a place.** `status` with `path`, `command` or `task` lists the memories that apply, and for each how it arrives: the `CLAUDE.md` section, a rules file (named), or a hook and when it fires; whether it is enforced; and the memories that would apply but are stale or expired.

---

## 9. Pending items (the hook → Claude contract)

| Type | Raised by | Claude answers with |
|---|---|---|
| `decision_cue` | `UserPromptSubmit` | `remember`, or say nothing needs keeping |
| `correction_cue` | `UserPromptSubmit` | `remember` (often superseding), `report_violation`, or say nothing needs keeping |
| `failure_resolved` | `PostToolUse` | `remember` with `kind: lesson` or `known_issue`, or say it is not a lesson |
| `stale_anchor` | `SessionStart` / `PostToolUse` | `update` or `restore`; if it seems over, Claude proposes retiring it to the person and retires only on their yes |
| `stale_instruction` (built; was `stale_claude_md`) | `SessionStart` | Tell the person and propose the fix, e.g. the corrected rule via `remember` plus removing their old line; their file is edited only if they agree. Asked once |
| `hand_edited` (built) | `SessionStart`, MCP writes, `PostToolUse` | `remember` / `update` / `retire` for each edit, then `render` with `accept_hand_edits: true` |
| `over_budget` (built) | `SessionStart`, `PostToolUse` | `update` to narrow scopes that aren't really project-wide, or leave them. Asked once |

---

## 10. Beyond the six jobs

- Turn a command that keeps failing into an instruction: covered by job 4.
- Retire instructions that never matter: the `unused` review finding, proposed to the person and never applied automatically.
- A review and a status the person controls (§8), with "keep as is".

---

## 11. Risks

| Risk | Mitigation |
|---|---|
| Noise: too many injections make Claude worse | One layer per memory, ≤ 3 per injection, once per session per scope |
| Missed decisions (cue detection is simple) | `Stop` safety net; `/mnemos:capture` by hand; Claude can record without a cue |
| False lessons | Same-family rule, Claude's judgement, "not a lesson" is valid |
| Hook latency | One entry script, no dependencies, small JSON files |
| `node` missing | Stated as a requirement in the README; Mnemos cannot detect it, because its hooks need Node to run |
| Secrets | §7; tests first |
| Loops (`Stop` blocking forever) | Each pending item is asked once, then dropped |
| macOS/Linux differences | Not mitigated by testing: only run on Windows. Tests simulate the path handling |
| `node` looked up by Claude Code | Hooks and the MCP server are started as `node` by Claude Code; how it resolves that name is outside Mnemos and not verified |

## 12. Verified behaviour (2026-12-13, Claude Code 2.1.346)

Each item was checked in the official docs (code.claude.com/docs/en/hooks, /memory, /plugins-reference, /skills, /mcp) and confirmed with a throwaway probe plugin, run under the same isolation as `try-plugin` (`--setting-sources project,local`, auto memory off), with `claude -p` on Haiku.

| # | Question | Docs | Experiment | Consequence for Mnemos |
|---|---|---|---|---|
| 1 | Can `PreToolUse` add context, and does `deny` reach Claude? | Yes: `additionalContext` is a `hookSpecificOutput` field; the `deny` reason is "shown to Claude" | Claude quoted the context text before each Bash call; a denied `echo forbidden-probe` never ran and Claude saw "PreToolUse:Bash hook error: MNEMOS-DENY: …" | Layer 5 delivery and job 6 blocking work as designed. Write deny reasons as full sentences: Claude reads them as an error |
| 2 | Is there `PostToolUseFailure`, and what does it carry? | Yes: `error`, `is_interrupt`, `duration_ms`; fires when a started tool fails, not on validation errors or permission denials | A failing `node fail.mjs` fired `PostToolUseFailure` (and **not** `PostToolUse`) with `error: "Exit code 3\nError: No active authentication profile…"`; its `additionalContext` reached Claude | Job 4 keys on `PostToolUseFailure`: first line = exit code (the only part Mnemos keeps). Successes come from `PostToolUse` only |
| 3 | Do `.claude/rules/` files with `paths:` load on demand under `try-plugin` settings? | Yes: loaded when Claude reads/writes/edits a matching file; project rules need `project` in `--setting-sources` | Reading `other/b.txt`: CLAUDE.md + always-on rule only. Reading `special/a.txt`: also the `special/**` rule, with an `InstructionsLoaded` event `reason: path_glob_match` | Layer 3 is native and free. `InstructionsLoaded` tells Mnemos which rules really reached Claude |
| 4 | Plugin MCP server: config and tool names | `.mcp.json` at plugin root, `${CLAUDE_PLUGIN_ROOT}` substituted; tools are `mcp__plugin_<plugin>_<server>__<tool>` | Server registered as `plugin:mnemos-probe:probe`; tool `mcp__plugin_mnemos-probe_probe__ping` worked; Claude first loaded its schema with `ToolSearch` (MCP tools are deferred) | Mnemos tools will be `mcp__plugin_mnemos_memory__remember` etc. Skills and `Stop` reasons must name the exact tool so Claude can find it |
| 5 | Skill names in a plugin | `skills/<name>/SKILL.md` → `/<plugin>:<name>` | `claude plugin validate` listed `skills: mnemos-probe:review`; `/mnemos-probe:review` ran the skill, which called the MCP tool | `/mnemos:review`, `/mnemos:status`, `/mnemos:capture` |
| 6 | Does a PreToolUse `ask` beat a permission allow rule? (2026-12-14) | `ask` asks the person to confirm in the UI | With `mcp__plugin_askprobe_memory__*` allowed in `settings.local.json`, `status` ran without a hook; with the hook answering `ask`, the headless run reported a permission denial carrying the hook's reason | The guard on weakening a block rule holds even when the person allowed all Mnemos tools; interactively it becomes a prompt |
| 7 | Hooks end to end (2026-12-14) | — | In `claude -p` runs on a seeded Power Pages project: the web-template rule reached Claude when the prompt named a template, and nothing but the blocking heads-up when editing a flow; `.portalconfig` edit stopped once → repeated on the person's insistence → break 1; next session break 2 → escalated; third session the edit was denied and Claude did not try another way; retiring the block rule was stopped by `ask` | Jobs 3 and 6 work in Claude Code, not only in tests |
| 8 | Capture loop end to end (2026-12-14) | — | Fresh project with a stand-in `pac` that fails until `pac auth create` ran: (1) "From now on always upload with --modelVersion 2" → Claude loaded `mnemos:capture` and saved the rule, creating `.mnemos/`; (2) upload failed, Claude ran `pac auth create && pac pages upload`, Stop asked once, Claude saved a lesson; (4) "publish the portal to dev": the first `pac pages upload` without the flag was paused once with the rule and the lesson, and Claude re-ran it with `--modelVersion 2` | Jobs 1 and 4 work in Claude Code. A prompt that literally says "run <command>" makes Claude run it first even when a lesson was shown, so lessons are phrased as what to do *before* |
| 9 | Lifecycle end to end (2026-12-14) | — | Git repo with two seeded memories; the `deploy:pages` script renamed to `deploy`, and `feature/redesign` holding a header commit. Session 1: the brief said the deploy memory is no longer applied (script gone); Stop asked once; Claude read package.json, updated statement, anchor and scope, and restored it. Session 2: Claude ran `git merge --no-ff feature/redesign`; the PostToolUse check expired "don't change the header until feature/redesign is merged" with "feature/redesign was merged into main" | Job 2 works in Claude Code, including mid-session |
| 10 | What the renderer can rely on (2026-12-14) | `InstructionsLoaded` carries `file_path`, `load_reason`, `globs`, `trigger_file_path` | Probe plugin whose SessionStart rewrote the `CLAUDE.md` block: Claude saw the *new* text, so SessionStart runs before `CLAUDE.md` is loaded. A rules file created mid-session by a command loaded on the next matching Read (`path_glob_match`). Comments on their own line were invisible to Claude; **inline** comments (`text <!-- x -->`) were visible. `InstructionsLoaded` fired for rules files, not for `CLAUDE.md` at startup in `-p` | Render at SessionStart and it is seen in that session; ids and the content hash go in own-line comments; delivery of the `CLAUDE.md` section is recorded at SessionStart, of rules files on `InstructionsLoaded` |
| 11 | Instruction files end to end (2026-12-14) | — | Git project with a hand-written `CLAUDE.md` that names a deleted script. (1) Two rules saved: Claude scoped "helper scripts target PowerShell 7" to `**/*.ps1` and the header rule to `site/web-templates/**`, so both went to `.claude/rules/mnemos/` and `CLAUDE.md` was not touched. (2) New session writing `scripts/clean.ps1`: the `.ps1` rule arrived only through its rules file (stats `via: rules_file`); Stop raised the outdated line, Claude proposed the fix and left the file alone. (3) A project-wide rule went into the `CLAUDE.md` section. (4) "Edit the Mnemos section directly": the Edit was denied, Claude used `update`, the line was rewritten in place. (5) A line added by hand inside the section: kept, Stop asked, Claude remembered it and called `render` with `accept_hand_edits` | Job 5 works in Claude Code. Claude added a rationale the person never gave: the skill and the question now say to keep their words and invent no reason |
| 12 | Only the person can start a skill (2026-12-14) | `disable-model-invocation: true`: "Claude can't invoke the skill on its own"; the description is not in Claude's context; Claude Code blocks a Claude-initiated call unless the person's message contains `/name`. Works for plugin skills | Fresh session, prompt "review the project memory and clean it up" with `Skill` allowed: Claude made no Skill call. It used the read-only `review` tool, presented the findings and asked; no write call | `/mnemos:review` stays the person's. The read-only tool stays available to Claude, so it can still answer "what needs attention?" without changing anything |
| 13 | Review and status end to end (2026-12-14) | `systemMessage` is shown to the user | Git project with a 6-week-old store and one of each finding. (1) First session: the reminder arrived as the SessionStart `systemMessage` (6 counted). `/mnemos:review`: Claude checked git and the files, showed 5 findings with a recommendation each, and asked; no write call, no denial. (2) Resumed with "1 yes, 2 merge and retire, 3 leave line 6, 4 keep, 5 <reason>, fix line 5, keep kebab": Claude did exactly that. The stale decision was updated and restored, the duplicate merged and retired, the reason saved in the person's words, the outdated line removed; line 6, the block rule and the unused rule untouched. (3) A new session the same week: no reminder. (4) `/mnemos:status site/web-pages/home.html` named the rules file and the project-wide rule. A plain "why wasn't I reminded…, how do I stop approving Mnemos tools?" made Claude load `mnemos:status` itself; it explained the allow rule and wrote no settings | The person-facing side works in Claude Code. A skipped finding comes back at the next review; "keep as is" (row 14) does not |
| 14 | Keep as is end to end (2026-12-14) | — | Same seeded project. Answering a review with "skip 1, keep 2–5 as is": one `keep` call for four findings, no memory or file changed, the skipped one not recorded; then "6 keep as is, 7 fix the line". A new session's review showed only the skipped finding. Changing the tabs rule brought its "no reason" finding back while the four other kept findings stayed hidden. Asked in plain words what needs attention, Claude used `review` | "Keep as is" holds until the thing it is about changes. Widening a rule's scope also produced a weak overlap finding (two different rules sharing the words "web" and "pages") |

**Other findings that change the design**

- **A PreToolUse `additionalContext` does not hold the action back.** The tool runs together with the context. That's why `remind` stops the first attempt instead of only adding a note (§4.1).

- **Hook paths are absolute.** `tool_input.file_path` arrives as an absolute path (on Windows with backslashes). The matcher must make it relative to the project root (§4.6) and normalise separators before glob matching.
- **Claude can hide failures.** In one run Claude appended `; echo "exit=$?"` to a command, which turned a failure into a success, so no `PostToolUseFailure` fired. Mnemos does not detect this; the `capture` skill asks Claude not to mask exit codes.
- **`CLAUDE_PLUGIN_DATA` is per plugin, not per project** (`~/.claude/plugins/data/<plugin-id>/`, kept across updates). Project memories stay in `<project>/.mnemos/`; plugin data is only for caches. Never write state into `CLAUDE_PLUGIN_ROOT`: it changes with every plugin version.
- **HTML comments on their own line in `CLAUDE.md` and rules files are stripped before Claude sees them**, so the `<!-- mnemos:start/end -->` markers, ids and hashes cost no context. Inline comments are *not* stripped (row 10).
- **`Stop` loops are capped** by Claude Code at 8 continuations in a row; Mnemos still asks once per pending item.
- **The validator wants more** than the starter manifest: `author` and a `license` (both added); it also suggests declaring network hosts. Mnemos makes no network calls.

**Testing pitfalls found (not Claude Code bugs to design around, but to know)**

- A project inside Claude Code's own temp folder (`…/Temp/claude/…`) loads **no** `CLAUDE.md` or rules. Test projects must live elsewhere.
- Starting `claude` from inside a Claude session passes on the parent's `CLAUDE*` environment variables. We cleared them as a precaution; we did not isolate whether they change anything. Testing from a plain terminal avoids the question.
