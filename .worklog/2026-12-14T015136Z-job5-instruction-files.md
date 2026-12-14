**Their words:**

Go with your recommendations, start with the checks

1. Local memories should remain hook-only. Never render personal memories into shared instruction files.
2. If someone manually edits the Mnemos managed section, keep those changes and ask Claude to turn them into proper memories before rewriting it
3. For existing hand-written instructions, only flag outdated or conflicting lines. Never modify them without my approval. We can consider a setup/import feature later
4. Rendering should be enabled by default

One thing I want to make clear: Mnemos should decide where a memory belongs based on its scope and state, but Claude should remain responsible for reasoning about its meaning, contradictions and whether it needs to be updated

Does it work? How it works?

**What I did:**

Checks: I ran two headless Claude Code probe experiments with a throwaway logging plugin. They showed:
- the SessionStart hook runs before CLAUDE.md is loaded;
- a rules file created mid-session is picked up;
- comments on their own line are hidden from Claude, but inline comments are not;
- InstructionsLoaded reports the file path for rules files (not for CLAUDE.md at startup in headless mode);
- PreToolUse fires before the rules file loads.

Build:
- New `lib/render.mjs`:
  - writes the CLAUDE.md section and the `.claude/rules/mnemos/` files;
  - detects hand edits with a hidden hash;
  - guards the generated parts.
- New `lib/instructions.mjs`: finds outdated references and related lines in the person's own instruction files.
- Hooks:
  - render at session start and after state changes;
  - a new InstructionsLoaded handler;
  - no repeating what the files already carry;
  - the edit guard.
- Three new questions for Claude in the capture loop: hand edits, outdated hand-written lines, and the line budget.
- MCP tools:
  - files are rewritten after every change;
  - a new `render` tool;
  - related hand-written lines are shown on `remember`;
  - `status` reports the instruction files.
- The capture skill now explains where memories land and how to treat the person's files.

Tests: 15 new scenario tests (127/127 pass).

End to end: five headless Claude Code runs on a test project.
- Rules landed in the right files.
- A rule arrived natively through its rules file.
- An outdated hand-written line was raised and left unedited.
- A direct edit of the section was denied, and Claude updated the memory instead.
- A hand edit was turned into a memory and the section rewritten.

Fixes along the way:
- Claude invented a rationale in one run, so I tightened the skill and the question wording.
- My PowerShell edit mis-encoded two test files; I repaired them and verified no characters were broken.

I updated docs/DESIGN.md (status, layout, job 5, pending items, §12 rows 10 and 11). `./check`: same single FAIL (README).

**Files changed:**
- solution/lib/render.mjs (new)
- solution/lib/instructions.mjs (new)
- solution/lib/deliver.mjs
- solution/lib/capture.mjs
- solution/lib/lifecycle.mjs
- solution/hooks/mnemos-hook.mjs
- solution/hooks/hooks.json
- solution/mcp/tools.mjs
- solution/skills/capture/SKILL.md
- solution/test/render.test.mjs (new)
- solution/test/hooks.test.mjs
- solution/test/mcp-server.test.mjs
- solution/test/mcp-tools.test.mjs
- docs/DESIGN.md

**Where it stands:** Job 5 is done and verified. Still to do: the review/status skills, the README, and the person's open decisions (owner name, LICENSE, repo name, first commit).
