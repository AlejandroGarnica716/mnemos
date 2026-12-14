# Verify the design's Claude Code assumptions

**Their words:**

Okay, let's hit these:

[pasted: the "12. Open items to verify before building" list from docs/DESIGN.md, about 7 lines]

Investigate and check from oficial sources from Claude Code and Anthropic. For every assumption, find relevant information, identify the behaviour and how it applies to Mnemos, run a minimal isolated experimental if the item is practical (Just to confirm it works and how it works. Explain to me the results)

Try again

**What I did:**

- I had three web-fetch helper agents read the official docs (hooks reference; memory and CLI reference; plugins reference, skills and MCP). They reported back with quotes, and I used their reports.
- I found that WSL still has no Linux distribution, so I used the Claude Code 2.1.346 binary bundled with the VS Code extension on Windows.
- I built a throwaway probe plugin (a logging hook script, a tiny MCP server, one skill) and a probe project in my scratch folder, validated the plugin with `claude plugin validate`, and ran headless `claude -p` experiments on Haiku with the same isolation flags as `try-plugin`.
- Confirmed: PreToolUse additionalContext and deny reach Claude; PostToolUseFailure fires (not PostToolUse) with "Exit code N" plus stderr; path-scoped rules load only for matching files (InstructionsLoaded reports path_glob_match); plugin MCP tool naming and namespaced skills work. The Stop block and `stop_hook_active` also behaved as documented.
- Rules first did not load at all. I traced it to the probe project sitting inside Claude's own temp folder; a copy in a neutral temp folder worked. I also cleared the inherited `CLAUDE*` variables, without isolating whether they mattered.
- By mistake I called the artifacts edit tool once with a dummy slug; it failed and changed nothing.
- I replaced §12 of docs/DESIGN.md with the verified results and design consequences, and updated the primer rows. I saved a memory note on how to run these experiments.

**Files changed:** docs/DESIGN.md, .worklog/2026-12-13T190751Z-verify-claude-code-assumptions.md (probe files were only in my scratch folder and a temp folder, outside the repo)

**Where it stands:** done. All five items verified; waiting for them to decide on starting the implementation.
