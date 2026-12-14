# Who decides what fixed a failure

**Their words:**

To be honest, this is my first time creating plugins. I'm still learning how it works. However, in the 4th requirement I see one possible issue: A command fails, and second one works. It doesn't mean the second one is the solution to the first one.

Example: In Power Platform CLI, if you run pac pages upload (fails), and then you run pac pages list to check the version from the one which should have uploaded before, those are different commands with different purposes

The plugin should know this behaviour, or is it something from Claude's reasoning?

**What I did:**

- I agreed that the job 4 idea I gave in the previous reply was too naive: a success after a failure is not proof of a fix.
- I explained the split between hooks (record facts, count, match, block) and Claude (judge cause and meaning).
- I walked through their `pac pages upload` / `pac pages list` / `pac auth create` example. Hooks record an open failure, link it only to the same command family, and at Stop ask Claude whether there is a lesson; Claude decides and writes it, or says there is none.
- I listed rules for it: same family only, no lesson without a resolution, Claude may answer "nothing to learn", corrections from them weigh most. I wrote no code.

**Files changed:** .worklog/2026-12-10T213529Z-failure-learning-causality.md

**Where it stands:** waiting for them; the next step is the detailed design (rule schema, hook map, runtime).
