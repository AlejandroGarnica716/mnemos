**Their words:**

Agreed. Let's make review's matching stricter

Two memories shouldn't be considered duplicates or contradictions just because they share keywords or apply to the same folder

I want the comparison to focus on their actual intent and the behavior they recommend. If they address different concerns, they should remain independent, even if they share a scope

**What I did:**

- Added `lib/similar.mjs`, used by review only. Words naming the folder or shared command, everyday words and words like "always"/"never" no longer count. Two rules pair up when they ask for much the same thing, or pick a different value or choice for it (tabs/spaces, npm/yarn, another number). Rules for folders that never meet are not compared. Hand-written lines are compared the same way. `remember` is unchanged.
- It compares words, not meaning (no model or embeddings), so I also told the review skill that pairs are only candidates and Claude must judge intent and call unrelated ones unrelated.
- Added 5 tests and updated 2. All 162 pass; the plugin validates.
- Real runs: the tabs/kebab false alarm is gone; a real duplicate and a real contradiction are still found; a quote-style pair that the words still catch was called unrelated by Claude.
- One run exposed a bug: during an overlap-only review, the end-of-turn stale-memory question fired and Claude tried to update a memory nobody approved (the permission prompt stopped it). Now any review, narrowed or not, keeps those questions quiet. Reran it: no write calls.
- Updated `docs/DESIGN.md`.

**Files changed:**

- solution/lib/similar.mjs (new)
- solution/test/similar.test.mjs (new)
- solution/lib/review.mjs
- solution/lib/capture.mjs
- solution/skills/review/SKILL.md
- solution/test/review.test.mjs
- docs/DESIGN.md

**Where it stands:**

Done and verified. Known limits: duplicates worded completely differently are missed, and some unrelated pairs are still listed for Claude to dismiss. Still open from before: the README (`./check` FAIL), author and LICENSE, and the first commit.
