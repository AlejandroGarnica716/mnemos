**Their words:**

If the user writes a prompt and provides instruction or rule, Mnemos should not provide an explanation user didn't provide. I would suggest to let it empty or unknown or, on the other hand, askw the user why

What abput Powershell? I don't get the issue

**What I did:** I made Mnemos never invent a reason for a rule:
- The `remember` tool and its `rationale` field now say to leave the reason out when the person gave none.
- Memories with no reason show "why: not given". The instruction files show no "Why" at all.
- When a rule is saved without a reason, the tool result tells Claude to ask the person one short question and add their answer with `update`.
- The capture skill, the MCP server instructions and the decision question say the same.

I added a test (128/128 pass). In a real Claude Code run, "name every flow with the prefix CT-" was saved with no reason, and Claude ended by asking "Why does this rule exist?"

I also explained the PowerShell observation from the previous turn. It was about the model's test command, not a Mnemos problem.

**Files changed:**
- solution/mcp/tools.mjs
- solution/mcp/server.mjs
- solution/lib/capture.mjs
- solution/skills/capture/SKILL.md
- solution/test/render.test.mjs

**Where it stands:** Done. Job 5 is complete; still to do are the review/status skills, the README and the person's open decisions.
