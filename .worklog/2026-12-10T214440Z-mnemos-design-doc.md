# Write the Mnemos design

**Their words:**

Okay, got it. I like the roles for each of them. One for Claude to reasons, one for hooks to observe

Let's start with the design. I want you to cover all architecture, technical design with each component, responsabilities and possible scenarios as pac examples

Take in account that all criterias must apply same principles: Hooks observe, Claude reasons and Mnemos stores. Also, add how the knowledge is retrieved in a future session

Include also the objects from Claude: MCP, skills, PreToolUse, Stop, etc

**What I did:**

- I wrote the design in `docs/DESIGN.md`: the observe / reason / store principle, a primer on the Claude Code building blocks, an architecture diagram, the plugin layout and the project data layout.
- It describes each component (hooks, Claude with skills, the store, the MCP tools), the memory object schema, six layers of retrieval in a future session, and the secrets policy.
- It walks each of the six jobs through observe → reason → store → retrieve with `pac` scenarios (modelVersion decision, release branch end condition, removed npm script, web template scope, auth failure lesson, paportal → pages supersede, `.portalconfig/` block).
- I chose Node ≥ 18 with no dependencies as the runtime and listed five Claude Code behaviours to verify before building. I wrote no implementation code.

**Files changed:** docs/DESIGN.md, .worklog/2026-12-10T214440Z-mnemos-design-doc.md

**Where it stands:** design written; waiting for their review and for the open items to be verified.
