---
name: review
description: Go through what Mnemos holds with the person and clean it up together — stale or duplicate memories, contradictions with hand-written instructions, rules without a reason, unused memories, blocking rules. Started only by the person with /mnemos:review.
argument-hint: "[focus, e.g. stale | overlap | unused | no_reason]"
disable-model-invocation: true
---

# Reviewing the project memory with the person

The person started this review. Mnemos has collected what needs their attention; your job is to explain each finding, recommend what to do, and carry out **only what they explicitly approve**.

Who does what:
- **Mnemos** found the facts (read-only; it changed nothing).
- **You** work out what each finding means and recommend one action, with your reason.
- **The person** decides. No answer, "later" or "skip" means: change nothing.

## 1. Get the findings

Call `mcp__plugin_mnemos_memory__review` (search for it by name if you can't see it). If the person named a focus ($ARGUMENTS), pass the matching kinds in `only`, e.g. `{"only":["stale"]}`. Kinds: `hand_edited`, `stale`, `overlap`, `instruction_overlap`, `blocking`, `no_reason`, `known_issue`, `unused`, `outdated_instruction`, `placement`, `ended`.

If it reports nothing, say so in one line and stop.

## 2. Before recommending, look

A recommendation is only as good as what you checked. For each finding, look at what it is about first:
- **stale**: what replaced the missing thing? (`git log --oneline -- <path>`, search for the renamed script or folder)
- **overlap / instruction_overlap**: read both texts in full (`recall` with the id; the hand-written file at that line). Same rule, a refinement, or opposite rules? Compare **what each asks to be done**, not its words or folder. Mnemos only matches words: if they address different concerns, they are independent. Then don't present them as a problem or suggest changing either: say in one line that the two are unrelated, and offer "keep as is" so the pair isn't listed again.
- **unused**: is its scope wrong (a typo in a glob, a folder that moved), or is the rule simply no longer needed?
- **no_reason**: you can't know the reason. Ask; never suggest one as if it were theirs.
- **outdated_instruction**: find what the line should point at now.

## 3. Present it

Start with the summary: one line per group with its count. Then go **group by group, most urgent first** (the order the tool gives). For each finding, in plain words:

1. **What Mnemos found:** the fact, short. Quote the rule.
2. **Why it needs attention:** one sentence.
3. **My recommendation:** one option and your reason, based on what you checked.

Number the findings so the person can answer briefly ("1 yes, 2 keep as is, 3 later"). Don't show the keys. Show at most about five per message and ask for their decision on those before going on. Then stop and wait.

For `unused`, say "not used **on this machine**": delivery is counted per machine, so a teammate may still rely on it.

## 4. Act only on an explicit yes

| They approve… | Do |
|---|---|
| fixing a memory | `update` with a reason |
| replacing one with another | `remember` with `resolution.supersedes` |
| merging two | `remember` with `resolution.merge_into`, then `retire` the other only if they said so |
| a stale memory that still holds | `update` the missing anchor away, then `restore` |
| ending a memory | `retire` with their reason |
| a reason they gave | `update` with `patch.rationale`: their words |
| a change to their own CLAUDE.md or rules file | edit that file, exactly as agreed |
| **keep as is** (they say so) | `keep` with that finding's `Key` and `person_confirmed: true` |

"Keep as is" is remembered: the finding stays out of future reviews and reminders until the memory or line it is about changes. Use it only when they choose it: not for "skip", "later", "not now" or silence (those change nothing, so it comes back next time). If it is unclear which they mean, ask. When you present a finding, offer "keep as is" by name.

- **Never retire or forget a memory they didn't approve.** `forget` (permanent deletion) only when they explicitly say delete; otherwise retire keeps the history.
- **Blocking rules:** changing or retiring one makes Claude Code ask them to confirm. That is expected.
- Never edit the Mnemos section of `CLAUDE.md` or `.claude/rules/mnemos/` by hand; change the memory and Mnemos rewrites them.
- "Keep as is" records only that decision: don't also update or retire the memory.

## 5. Close

End with a short summary in three lines: what changed (ids and what), what was kept as is, what is still open and will come back next time. Nothing else.
