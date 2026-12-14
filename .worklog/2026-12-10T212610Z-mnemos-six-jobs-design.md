# Map Mnemos to the six jobs

**Their words:**

Fine! WSL and Ubuntu are still downloading. Let's continue with Mnemos

I want to cover all the six hackathon evaluation criteria. You mention 4th and 6th are still weak in comparisson to others

Let's start from Mnemos. Identify the 6 evaluation criteria (Including the 4th and 6th missing from initial idea) and identify how to execute with real Claude Code capacity. Is this a helpful idea ? How to extend Mnemos to the missing requirements?

**What I did:**

- I answered in the chat with a design analysis; I wrote no code.
- I listed the Claude Code features Mnemos can use (SessionStart, UserPromptSubmit, PreToolUse with deny, PostToolUse and PostToolUseFailure, Stop hooks, path-scoped `.claude/rules/`, a managed CLAUDE.md section, skills and commands).
- I mapped each of the six jobs to a mechanism and a demo moment. I extended the idea with learning from failures (pair a failed command with the next one that succeeds, and correction messages) for job 4, and with remind-then-deny escalation through PreToolUse for job 6.
- I named the risks (extraction quality, noise, portability of the hook runtime, scope) and proposed an order to build in.

**Files changed:** .worklog/2026-12-10T212610Z-mnemos-six-jobs-design.md

**Where it stands:** waiting for them to agree before writing the detailed design (rule schema, hook map, runtime choice).
