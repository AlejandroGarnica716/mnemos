**Their words:** "Well. It obviously tried to create a profile and asked me for auth, but that is a fictional account so I couldn't log in. However, I saw transcription and Claude's reasoning, and it mentioned the plugin:mnemos:memory"

**What I did:** Checked the manual test project.
- The local account rule was delivered once, at 00:37:18 UTC, by the before-tool hook (via "tool_use"), in a new session. That means it arrived with Claude's first pac command, not before it, as I had said it would. The message hook stays silent for the one-word family "pac".
- No hook errors. The rule is still only in .mnemos/local/.
- The stats can't tell whether Claude also called the recall tool, so the "plugin:mnemos:memory" the user saw may be the MCP server rather than the hook. I told the user how to tell the two apart.

No code changed.

**Files changed:** none (this entry only).

**Where it stands:** Job 3 is manually verified, including the local account rule. Waiting for the user to decide on letting one-word command families match messages, so the account rule arrives before the first pac command. Job 6 manual testing is next.
