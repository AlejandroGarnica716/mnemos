**Their words:** "Yes, close the gap for one-word commands

Once you fix, let's continue working on Mnemos' behavior and reasoning"

**What I did:**
- **One-word commands:** a message that names a program like `pac` or `npm` now brings back memories scoped to it, before any command runs. Everyday words such as node, make or find don't count. Added tests; DESIGN.md updated.
- **Asked the user three questions about the next part.** They chose:
  - jobs 1 and 4 (the capture loop) plus the capture skill
  - answers through the existing tools, each item asked once
  - one final ask at the end of a turn
- **Built the capture loop:**
  - cue detection in messages, failure records, and failures resolved by the same command family
  - a once-only Stop ask
  - state kept in the plugin data folder until `.mnemos/` exists
  - journal saves that merge with what is on disk
  - the `mnemos:capture` skill
- **Dropped the planned `resolve_failure` and `dismiss` tools,** as the user chose.
- **Fixed what real Claude Code runs exposed:**
  - `2>&1` was split as if it were two commands.
  - Looking-around commands (ls, cat, head, file) counted as steps in between.
  - A fix in the same command line (`pac auth create && pac pages upload`) wasn't recognised.
  - Claude phrased lessons as "when it fails…". The skill now says to phrase them as what to do before.
- **Asked one more question:** a lesson reached Claude together with its command, too late to help. The user chose "pause once" for lessons and known issues. I built it and tested it in Claude Code: the first upload without `--modelVersion 2` was paused, and Claude re-ran it with the flag.
- **Results:** 100/100 tests pass. Ten Claude Code runs on a stand-in `pac` project in %TEMP%. `./check` gives the same single FAIL (README). `plugin validate` passes; the directory check still wants a LICENSE.

**Files changed:**
- solution/lib/scope.mjs, solution/lib/journal.mjs, solution/lib/deliver.mjs, solution/hooks/mnemos-hook.mjs, solution/hooks/hooks.json
- solution/lib/capture.mjs (new), solution/skills/capture/SKILL.md (new)
- solution/test/capture.test.mjs (new), solution/test/hooks.test.mjs, solution/test/scope.test.mjs
- docs/DESIGN.md

**Where it stands:** Jobs 1, 3, 4 and 6 are built and tested. Not built yet:
- job 2 (end conditions and stale anchors at session start)
- job 5 (the renderer)
- the review/status skills and the README

Waiting on the user: owner name, LICENSE, repo name, first commit.
