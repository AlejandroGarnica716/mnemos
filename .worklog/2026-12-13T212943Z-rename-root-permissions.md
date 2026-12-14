# Rename to mnemos, shared project root, permission docs

**Their words:**

Let's do it! Go with the rename and solve the two identified issues

I agree with using `mnemos` as the plugin name, `mnemos` as the marketplace name, and `memory` as the MCP server key

I also agree with the project root resolution approach:
1. Find the nearest parent folder containing an existing '.mnemos/'
2. If none exists, use the Git repository root
3. If there is no Git repository, fall back to `CLAUDE_PROJECT_DIR`

I want both the Memory Engine and the future hooks to use the same project root resolution logic. We shouldn't end up creating separate memory stores just because Claude Code was launched from a subfolder

For permissions, let's keep the first interaction transparent. Claude Code can ask the user to authorize Mnemos tools. We can also offer to add a permanent allow rule to the project's settings, but only after the user explicitly agrees. Mnemos must not silently grant permissions to its own tools

Let's implement these changes now

About permissions: Before writing anything to `.claude/settings.json`, verify the exact Claude Code settings structure and permission syntax

For now:
- Don't automatically grant permissions
- Don't implement a hook that approves Mnemos tools itself
- Keep the initial authorization flow intact
- Document how a user can opt into a permanent project-level allow rule

Once you complete: Run the existing Memory Engine tests. and './check'

Explain what changed, what you tested, and anything that still needs my decision

Try again

**What I did:**

- I verified the permission syntax in my scratch probe project (outside the repo): `{"permissions": {"allow": ["mcp__plugin_<plugin>_<server>__*"]}}` worked in `.claude/settings.local.json`; the same rule in `.claude/settings.json` was ignored because the probe folder was never trusted, and Claude Code printed a message saying so. I did not edit their global Claude config to fake trust.
- I renamed the plugin to `mnemos` in plugin.json and marketplace.json, set the marketplace name to `mnemos`, and replaced the placeholder descriptions. The owner is still "Your name".
- I added `resolveProjectRootInfo()` to `solution/lib/paths.mjs` (existing .mnemos/ up to the git root, then the git root, then the launch folder; never home or a drive root) and made the store use it. I added 6 tests, including a real-folder test that a subfolder launch reuses the root store.
- I updated docs/DESIGN.md: final tool and skill names, a project-root section, and a permissions section with the opt-in allow rule and the trust caveat. Nothing grants permissions and no hook approves Mnemos tools.
- Tests: 47 of 47 pass. `./check`: plugin valid, no secrets; the README FAIL and the uncommitted work log WARN remain. `claude plugin validate .` passes for the marketplace, with warnings for the missing author and marketplace description.

**Files changed:** solution/.claude-plugin/plugin.json, .claude-plugin/marketplace.json, solution/lib/paths.mjs, solution/lib/store.mjs, solution/test/paths.test.mjs, solution/test/store.test.mjs, docs/DESIGN.md, .worklog/2026-12-13T212943Z-rename-root-permissions.md

**Where it stands:** done; nothing committed. Waiting for them on the owner/author name, the public GitHub repo, and the next step (MCP server).
