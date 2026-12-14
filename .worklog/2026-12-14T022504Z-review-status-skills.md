**Their words:**

Great! I'm aligned with your four recommendations.

Let's go with:

1. A separate, read-only `review` tool. Keep `status` focused on reporting
2. Consider a memory unused if it has been active for at least 30 days without ever being delivered, or hasn't been delivered in the last 60 days. Make it clear that delivery statistics are local to the current machine
3. Only I can start `/mnemos:review`. Claude can still use `/mnemos:status`. Before implementing this restriction, verify that Claude Code actually supports preventing the model from invoking a skill
4. Yes, suggest `/mnemos:review` at session start when there are at least five pending items, but only once per week. Keep the reminder short and non-intrusive

A couple of things I want to preserve:

- Review should explain why each memory needs attention and recommend what to do, but never change anything without my explicit approval
- Dismissing the weekly reminder should prevent it from appearing again during that week
- Never automatically delete or retire memories

Once that's clear, proceed with both skills, tests and realistic Claude Code scenarios as we have been working

**What I did:**

- A helper agent read the Claude Code skills docs for me. It reported that `disable-model-invocation: true` takes a skill's description out of Claude's context and blocks Claude from starting it, and that this works for plugin skills. I then confirmed this with a real run.
- I added a read-only `review` tool (`lib/review.mjs`) that lists findings, most urgent first. Each comes with facts, why it matters and the options. Three groups are listed but don't count toward the reminder: blocking rules, old known issues and recent expiries.
- "Unused" is active 30+ days and never delivered, or not delivered in 60 days, counted on this machine only. The stats file now records when this machine started counting, so a fresh clone doesn't flag everything as unused.
- I added the weekly reminder at a fresh session start when 5 or more items wait. It is one line shown to the person (`systemMessage`), not to Claude. Showing it counts as that week's reminder, and running a review also resets the week. It can be turned off in `.mnemos/config.json`.
- I extended `status` with path, command or task: which memories apply there, how each reaches Claude, and which are stale or expired.
- I wrote both skills: `review` (only the person can start it; approval required for every change) and `status` (Claude may use it; it explains the allow rule but never adds it).
- No automatic retiring anywhere: I changed the stale and hand-edit questions, the retire tool description and the capture skill so Claude proposes retiring and waits.
- A review now counts as having asked the Stop questions it already showed, so they aren't raised twice. I found this repeat in the first real run.
- I wrote 21 new tests and updated 3 existing ones. All 149 pass.
- I ran four real Claude Code scenarios on a seeded 6-week-old project:
  - the review presented the findings and asked, with no writes;
  - resumed with answers, Claude did exactly what was approved and nothing else;
  - asked in plain words, Claude could not start the review skill; it used the read-only tool and asked;
  - `status` with a path and a plain question worked, and no settings were written.
- I updated `docs/DESIGN.md`.

**Files changed:**

- solution/lib/review.mjs (new)
- solution/skills/review/SKILL.md (new)
- solution/skills/status/SKILL.md (new)
- solution/test/review.test.mjs (new)
- solution/lib/store.mjs
- solution/lib/render.mjs
- solution/lib/capture.mjs
- solution/mcp/tools.mjs
- solution/hooks/mnemos-hook.mjs
- solution/skills/capture/SKILL.md
- solution/test/mcp-server.test.mjs
- solution/test/mcp-tools.test.mjs
- solution/test/lifecycle.test.mjs
- docs/DESIGN.md

**Where it stands:**

Done and verified with tests and real runs. Two points are waiting for the person:

- Claude can't start the review skill, but it can still call the read-only review tool when asked in plain words.
- A "leave it" answer is not remembered, so that finding comes back at the next review.

Still open from before: the README (`./check` FAIL), author and LICENSE, and the first commit.
