**Their words:**

> Before committing or pushing, I want to verify a few things about Mnemos
>
> We haven't tested it on Linux, so let's be honest about that. I don't want to claim cross-platform compatibility just because the code handles different path formats
>
> Also, I want to confirm the README's privacy claims against the actual implementation
>
> Please do a final read-only audit:
>
> 1. Run `./check` on the current working tree and report the exact result
> 2. Review the code for any external network requests, API calls, telemetry, or dependencies on external services
> 3. Confirm whether Mnemos invokes any AI model directly. I understand Claude Code itself uses Claude, but Mnemos shouldn't make its own model calls
> 4. Check whether any dependency or script could unexpectedly introduce network activity
> 5. Confirm which platforms have actually been tested and which haven't
>
> Don't modify files, commit or push anything yet. I just want the findings and any discrepancies between the implementation, README and DESIGN.md

**What I did:**
- Ran ./check: no FAIL, 1 WARN (work log not committed).
- Read the code for network use, processes, model calls and dependencies: found no network or model calls and no third-party packages.
- Planted fake secrets in a temporary project: some were kept in Mnemos's session state file, and a secret typed as a command argument can end up in the stored command name.
- Found that on Windows a git.exe placed in a project folder would be run instead of the real git (tried with a harmless stand-in).
- Listed where README.md and docs/DESIGN.md say more than the code does.
- Changed no project file, committed and pushed nothing. This log entry is the one new file, as CLAUDE.md requires.

**Files changed:** none (besides this entry)

**Where it stands:** waiting for their decision on fixing the findings before any commit.
