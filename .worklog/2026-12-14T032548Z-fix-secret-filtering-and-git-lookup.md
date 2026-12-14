**Their words:**

> Yes, fix the secret filtering. This is the most important than any other thing right now.
>
> I agree with all recommendations as this is the most important part of the project in a public repo. Also fix the git lookup, but don't commit yet
>
> Update README.md and DESIGN.md so they accurately describe the implementation, including:
>
> What information is stored locally
> What information may be sent to Anthropic through Claude Code's context
> The fact that only Windows has been tested

**What I did:**
- Session state now goes through the secret filter when saved, and no longer copies lines from the person's files.
- Command names now stop before anything that could be a value.
- Went one step past my recommendation: a failed command keeps only its exit code, no error text.
- Added filter rules for a few more secret formats, and tests that plant fake secrets and search what was written.
- git is now started only from PATH, never from the project folder.
- Updated README.md and docs/DESIGN.md.
- Ran 170 tests (all pass), repeated the planted-secret probe (nothing kept), and ran a real ./try-plugin failure-and-fix session (lesson saved, password not stored).
- Did not commit or push.

**Files changed:** solution/lib/ (git.mjs new; capture, journal, lifecycle, redact, scope), solution/mcp/tools.mjs, solution/hooks/mnemos-hook.mjs, solution/test/ (secrets.test.mjs new; capture, hooks, render), README.md, docs/DESIGN.md

**Where it stands:** fixes done; waiting for their review before committing.
