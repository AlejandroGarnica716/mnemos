// /mnemos:review — the deliberate pass over what Mnemos holds, which the person starts.
// The hooks ask about one thing at a time, once, while Claude works. What they let go (and slow
// problems no single moment reveals: rules nobody uses, duplicates, rules without a reason) is
// collected here.
//
// Mnemos only finds facts; this module never changes anything. Claude reads each finding, says
// what it means and recommends one action; the person decides. Nothing is retired or deleted
// unless the person says so.
//
// Findings, most urgent first (`counts`: whether it counts toward the weekly reminder):
//   hand_edited           Mnemos parts of instruction files edited by hand (or markers broken)
//   stale                 memories not applied because something they depend on is gone
//   overlap               two active memories that may say the same thing, or opposite things
//   instruction_overlap   an active memory and a hand-written line on the same subject
//   blocking              rules that deny actions, with their break history   (counts: no)
//   no_reason             rules saved without a reason
//   known_issue           open known issues older than 30 days                 (counts: no)
//   unused                not delivered on this machine (30 days never / 60 days since last)
//   outdated_instruction  hand-written lines that point at something gone
//   placement             project-wide rules over the CLAUDE.md budget, or that look narrower
//   ended                 memories that expired in the last 30 days            (counts: no)

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { sameConcern, lineConcerns } from './similar.mjs';
import { projectProbe } from './lifecycle.mjs';
import { readConfig, readRendered, planInstructions, parseBlock, MAX_CLAUDE_MD_RULES } from './render.mjs';
import { staleInstructions, handWrittenInstructions, referencesIn } from './instructions.mjs';

const DAY = 24 * 60 * 60 * 1000;
export const UNUSED_NEVER_DAYS = 30;
export const UNUSED_SINCE_DAYS = 60;
export const KNOWN_ISSUE_DAYS = 30;
export const ENDED_DAYS = 30;
export const REMINDER_MIN = 5;
export const REMINDER_EVERY_DAYS = 7;

export const GROUPS = [
  ['hand_edited', 'Instruction files edited by hand'],
  ['stale', 'Stale memories (not applied until reviewed)'],
  ['overlap', 'Possible duplicates or contradictions between memories'],
  ['instruction_overlap', 'Memories and hand-written instructions on the same subject'],
  ['blocking', 'Rules that block actions'],
  ['no_reason', 'Rules saved without a reason'],
  ['known_issue', 'Known issues still open'],
  ['unused', 'Memories not used on this machine'],
  ['outdated_instruction', 'Hand-written instructions that point at something gone'],
  ['placement', 'Project-wide rules: budget and scope'],
  ['ended', 'Ended recently (for your information)'],
];
const NOT_COUNTED = new Set(['blocking', 'known_issue', 'ended']);

const days = (ms) => Math.floor(ms / DAY);
const ago = (iso, now) => days(now().getTime() - Date.parse(iso));

/** When the memory last became active: its creation, or the status change that made it active again. */
export function activeSince(m) {
  const back = [...(m.history || [])].reverse().find((h) => h.event === 'status_changed');
  return back?.at && back.at > m.created_at ? back.at : m.created_at;
}

/** Enforced prohibitions: never triggering them means the rule works, not that it is unused. */
const enforced = (m) => m.enforcement.level === 'block' || (m.enforcement.level === 'remind' && m.enforcement.match);

/**
 * Is a memory unused on this machine? Delivery stats live in .mnemos/state/ (never committed), so
 * a rule a teammate relies on can look unused here. Days before this machine started counting
 * don't count. Returns a fact string or null.
 */
export function unusedFact(m, { stat, statsSince, now }) {
  if (enforced(m) || !statsSince) return null; // !statsSince: this machine has not counted anything yet
  const since = activeSince(m);
  const counted = statsSince > since ? statsSince : since;
  if (!stat?.last_delivered) {
    const d = ago(counted, now);
    return d >= UNUSED_NEVER_DAYS ? `never delivered on this machine in the ${d} days since ${counted === since ? 'it became active' : 'this machine started counting'}` : null;
  }
  const last = stat.last_delivered > since ? stat.last_delivered : since;
  const d = ago(last, now);
  return d >= UNUSED_SINCE_DAYS ? `last delivered on this machine ${d} days ago (${stat.delivered} time${stat.delivered === 1 ? '' : 's'} in all)` : null;
}

/** A project-wide rule that names a folder or file may belong to that part of the project only. */
function looksScoped(m) {
  return referencesIn(m.statement).some((r) => r.type === 'path' && /\//.test(r.value) && !/^[a-z]+:/i.test(r.value));
}

const short = (m) => `${m.id} "${m.statement.length > 140 ? `${m.statement.slice(0, 139)}…` : m.statement}"`;
/** A memory as it is now: any change (statement, scope, reason, status, a new break) bumps the revision. */
const rev = (m) => `${m.id}@${m.revision}`;
const hash = (s) => createHash('sha256').update(s).digest('hex');

/**
 * A finding's key: its kind plus what it is about, exactly as it is now (memory revisions, the
 * text of a hand-written line, the content of an edited file). "Keep as is" is remembered by key,
 * so it holds only while nothing it is about changes.
 */
export const findingKey = (type, basis) => `rf_${hash(`${type}\n${basis}`).slice(0, 10)}`;

/** The Mnemos part of a file as it is now: a rules file, or only the managed block of CLAUDE.md. */
function handEditedBasis(store, file) {
  let text = '';
  try { text = fs.readFileSync(path.join(store.root, file), 'utf8'); } catch { /* gone */ }
  return `${file}\n${hash((parseBlock(text)?.inner ?? text).replace(/\r\n?/g, '\n'))}`;
}
const budgetBasis = (overflow) => `budget\n${overflow.map(rev).sort().join(' ')}`;

/** The keys the hooks need, to stay quiet about what the person chose to keep as is. */
export const handEditedKey = (store, file) => findingKey('hand_edited', handEditedBasis(store, file));
export const overBudgetKey = (overflow) => findingKey('placement', budgetBasis(overflow));

/**
 * Everything that needs the person's attention, as facts with suggested options. Findings the
 * person chose to keep as is are left out (includeKept: shown, marked with kept_at).
 * Returns { findings: [{ key, type, ids, facts, why, options, counts, kept_at }], counted, kept, all, problems }.
 */
export function reviewFindings(store, { now = () => new Date(), probe = projectProbe(store.root), includeKept = false } = {}) {
  const { memories, problems } = store.list();
  const active = memories.filter((m) => m.lifecycle.status === 'active');
  const findings = [];
  const add = (type, { basis, ...f }) => findings.push({ key: findingKey(type, basis), type, ids: [], ...f, counts: !NOT_COUNTED.has(type) });

  // 1. Hand edits: the person's text wins until it is recorded.
  if (readConfig(store).render) {
    const on = readRendered(store.root);
    for (const f of [on.claudeMd, ...on.rules].filter((x) => x && (x.handEdited || x.broken))) {
      add('hand_edited', {
        basis: handEditedBasis(store, f.file),
        file: f.file,
        facts: f.broken ? `${f.file}: the Mnemos start/end markers are damaged, so Mnemos no longer touches this part.` : `${f.file}: the Mnemos part was edited by hand, so Mnemos keeps it as it is and stopped rewriting it.`,
        why: 'Until the edits are recorded as memories, the file and the memories say different things, and the edit is lost the next time someone accepts a rewrite.',
        options: ['record each edit as a memory (remember / update; a removed line: ask whether to retire that memory), then render with accept_hand_edits', 'keep as is (the hand edit stays; Mnemos keeps not rewriting that file)'],
      });
    }
  }

  // 2. Stale.
  for (const m of memories.filter((x) => x.lifecycle.status === 'stale')) {
    add('stale', {
      basis: rev(m),
      ids: [m.id],
      facts: `${short(m)}: ${m.lifecycle.status_reason || 'something it depends on is gone'}.`,
      why: 'It is not applied while stale: if it still holds, Claude is missing a rule; if it doesn\'t, it is clutter.',
      options: ['update it to what replaced the missing thing', 'restore it (if still true as written; remove the missing anchor first)', 'retire it (only if the person agrees it no longer holds)'],
    });
  }

  // 3. Memories that may duplicate or contradict each other.
  for (let i = 0; i < active.length; i++) {
    for (let k = i + 1; k < active.length; k++) {
      const concern = sameConcern(active[i], active[k]);
      if (!concern) continue;
      add('overlap', {
        basis: [rev(active[i]), rev(active[k])].sort().join(' '),
        ids: [active[i].id, active[k].id],
        facts: `${short(active[i])} and ${short(active[k])}: ${concern}.`,
        why: 'Two rules about one behaviour either repeat each other (noise) or disagree (Claude gets contradicting rules). Mnemos only compares words: read both and judge whether they are about the same thing at all.',
        options: ['same rule: merge (remember with merge_into, or update one and retire the other with the person\'s yes)', 'one replaces the other: remember with supersedes', 'different rules: keep both as is'],
      });
    }
  }

  // 3b. A memory and the person's own lines on the same behaviour.
  let lines = [];
  try { lines = handWrittenInstructions(store.root).flatMap((src) => src.lines.filter((l) => !/^#/.test(l.text)).map((l) => ({ file: src.file, line: l.n, text: l.text.slice(0, 200) }))); } catch { /* unreadable */ }
  for (const m of active.filter((x) => x.visibility !== 'local')) {
    for (const r of lines.filter((l) => lineConcerns(m, l.text)).slice(0, 3)) {
      add('instruction_overlap', {
        basis: `${rev(m)}\n${r.file}\n${r.text}`,
        ids: [m.id],
        file: r.file,
        facts: `${short(m)} and ${r.file}:${r.line} "${r.text}".`,
        why: 'The same rule in two places drifts apart; opposite rules leave Claude guessing. Mnemos keeps its copy up to date, not the hand-written one.',
        options: ['the line repeats the memory: propose removing the line (only with the person\'s yes)', 'they disagree: ask which one holds, then update the memory or the line', 'different subjects: keep both as is'],
      });
    }
  }

  // 4. Blocking rules: only the person can lift them.
  for (const m of active.filter((x) => x.enforcement.level === 'block')) {
    const v = m.enforcement.violations;
    const last = v.length ? v[v.length - 1] : null;
    add('blocking', {
      basis: rev(m),
      ids: [m.id],
      facts: `${short(m)} denies matching actions${m.enforcement.match ? ` (${m.enforcement.match.tool}${m.enforcement.match.path_glob ? ` ${m.enforcement.match.path_glob}` : ''}${m.enforcement.match.command_regex ? ` /${m.enforcement.match.command_regex}/` : ''})` : ''}; broken ${v.length} time(s)${last ? `, last ${last.at.slice(0, 10)}${last.evidence ? `: ${last.evidence}` : ''}` : ''}.`,
      why: 'A block is the strongest thing Mnemos does. Check it still matches what the person wants.',
      options: ['keep it as is', 'soften it to remind (update enforcement; Claude Code asks the person to confirm)', 'retire it (asks the person)'],
    });
  }

  // 5. No reason given.
  for (const m of active.filter((x) => !x.rationale && x.source.who !== 'observed')) {
    add('no_reason', {
      basis: rev(m),
      ids: [m.id],
      facts: `${short(m)} has no reason (shown as "why: not given").`,
      why: 'A rule without a reason is hard to judge later: nobody knows when it stops applying.',
      options: ['ask the person why, and add their answer with update', 'keep as is, without a reason'],
    });
  }

  // 6. Known issues still open.
  for (const m of active.filter((x) => x.kind === 'known_issue' && ago(activeSince(x), now) >= KNOWN_ISSUE_DAYS)) {
    add('known_issue', {
      basis: rev(m),
      ids: [m.id],
      facts: `${short(m)} has been open ${ago(activeSince(m), now)} days.`,
      why: 'If it was fixed, Claude still works around a problem that no longer exists.',
      options: ['still open: keep as is', 'fixed: retire it with how it was fixed (with the person\'s yes), or turn it into a lesson'],
    });
  }

  // 7. Unused on this machine.
  const stats = store.stats();
  const statsSince = store.statsSince();
  for (const m of active) {
    const fact = unusedFact(m, { stat: stats[m.id], statsSince, now });
    if (!fact) continue;
    add('unused', {
      basis: rev(m),
      ids: [m.id],
      facts: `${short(m)}: ${fact}.`,
      why: 'A memory that never comes back may be scoped to the wrong place, or may no longer be needed. Delivery is counted per machine: a teammate may still use it.',
      options: ['fix its scope so it comes back where it matters (update)', 'retire it (only if the person agrees it is no longer needed)', 'keep as is'],
    });
  }

  // 8. Outdated hand-written lines: all of them, also those raised once before.
  let outdated = [];
  try { outdated = staleInstructions(store.root, { probe }); } catch { /* unreadable */ }
  for (const s of outdated) {
    add('outdated_instruction', {
      basis: `${s.file}\n${s.text}\n${s.missing.join('|')}`,
      file: s.file,
      facts: `${s.file}:${s.line} "${s.text}": ${s.missing.join('; ')}.`,
      why: 'Claude reads this line every time and may follow it to something that no longer exists.',
      options: ['propose the corrected line, or the rule as a memory and the line removed (edit only with the person\'s yes)', 'keep the line as is'],
    });
  }

  // 9. Placement of project-wide rules.
  const plan = planInstructions(active);
  if (plan.overflow.length) {
    add('placement', {
      basis: budgetBasis(plan.overflow),
      ids: plan.overflow.map((m) => m.id),
      facts: `${plan.claudeMd.length + plan.overflow.length} project-wide memories; the CLAUDE.md section holds ${MAX_CLAUDE_MD_RULES}, so ${plan.overflow.length} arrive only through hooks.`,
      why: 'Project-wide should mean true for any work here; every one costs attention in every session.',
      options: ['narrow the ones that are really about some folders, commands or kinds of work (update scope)', 'keep them as is'],
    });
  }
  for (const m of active.filter((x) => x.scope.global && x.visibility !== 'local' && looksScoped(x))) {
    add('placement', {
      basis: `scope\n${rev(m)}`,
      ids: [m.id],
      facts: `${short(m)} is project-wide but names a specific folder or file.`,
      why: 'Scoped to that folder, it would come back exactly when that part is touched, and leave the CLAUDE.md section shorter.',
      options: ['narrow scope.paths with update', 'it really is project-wide: keep as is'],
    });
  }

  // 10. Recently ended, for the person to confirm.
  for (const m of memories.filter((x) => x.lifecycle.status === 'expired')) {
    const at = [...(m.history || [])].reverse().find((h) => h.event === 'status_changed')?.at || m.updated_at;
    if (ago(at, now) > ENDED_DAYS) continue;
    add('ended', {
      basis: rev(m),
      ids: [m.id],
      facts: `${short(m)} expired ${at.slice(0, 10)}: ${m.lifecycle.status_reason || 'its end condition was met'}.`,
      why: 'Its end condition was met, so it no longer applies. Worth a glance in case the condition was wrong.',
      options: ['keep as is', 'restore it with a new end condition (update "until", then restore)'],
    });
  }

  const order = Object.fromEntries(GROUPS.map(([t], i) => [t, i]));
  findings.sort((a, b) => order[a.type] - order[b.type]);
  const kept = readReviewState(store).kept ?? {};
  for (const f of findings) if (kept[f.key]) f.kept_at = kept[f.key].at;
  const shown = includeKept ? findings : findings.filter((f) => !f.kept_at);
  return { findings: shown, counted: shown.filter((f) => f.counts && !f.kept_at).length, kept: findings.filter((f) => f.kept_at).length, problems };
}

/**
 * The person chose "keep as is": remember those findings (on this machine) so reviews and the
 * reminder leave them out until what they are about changes. Only keys of current findings count.
 * Returns { kept: [finding], unknown: [key] }.
 */
export function keepFindings(store, keys, { now = () => new Date() } = {}) {
  const current = reviewFindings(store, { now, includeKept: true }).findings;
  const found = current.filter((f) => keys.includes(f.key));
  const unknown = keys.filter((k) => !current.some((f) => f.key === k));
  if (found.length) {
    store.init(); // state/ must be gitignored before anything is written there
    const kept = { ...(readReviewState(store).kept ?? {}) };
    for (const f of found) kept[f.key] = { type: f.type, about: f.ids.length ? f.ids : [f.file], at: now().toISOString() };
    writeReviewState(store, { kept });
  }
  return { kept: found, unknown };
}

/** Has the person chosen to keep this finding as is? */
export const isKept = (store, key) => Boolean(readReviewState(store).kept?.[key]);

/** The review tool's answer: a count per group, then every finding with facts, why and options. */
export function formatReview({ findings, problems, kept = 0 }, { only } = {}) {
  const shown = only?.length ? findings.filter((f) => only.includes(f.type)) : findings;
  const keptNote = kept ? `${kept} finding(s) the person chose to keep as is are not shown.` : '';
  if (!shown.length) {
    return `Mnemos review: nothing needs attention${only?.length ? ` in ${only.join(', ')}` : ''}. Nothing was changed.${keptNote ? ` ${keptNote}` : ''}${problems.length ? `\nUnreadable memory files: ${problems.map((p) => p.file).join(', ')}.` : ''}`;
  }
  const lines = [
    'Mnemos review — read-only: nothing was changed. For each finding, say what it means and recommend ONE option, then wait for the person\'s answer. Change nothing they did not explicitly approve; never retire or forget a memory on your own. When they explicitly choose "keep as is" for a finding, record it with keep and its key (keys are for the tool; don\'t show them).',
    '',
    'Summary:',
  ];
  for (const [type, title] of GROUPS) {
    const n = shown.filter((f) => f.type === type).length;
    if (n) lines.push(`- ${title}: ${n}`);
  }
  for (const [type, title] of GROUPS) {
    const group = shown.filter((f) => f.type === type);
    if (!group.length) continue;
    lines.push('', `## ${title}`);
    group.forEach((f, i) => {
      lines.push(`${i + 1}. ${f.facts}`, `   Why it matters: ${f.why}`, `   Options: ${f.options.join(' | ')}`, `   Key: ${f.key}`);
    });
  }
  if (shown.some((f) => f.type === 'unused')) lines.push('', 'Note: delivery is counted on this machine only (.mnemos/state/ is not committed). Say "not used on this machine", never "nobody uses it".');
  if (keptNote) lines.push('', keptNote);
  if (problems.length) lines.push('', `Unreadable memory files: ${problems.map((p) => `${p.file} (${p.error})`).join('; ')}.`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- the weekly reminder

const reviewStateFile = (store) => path.join(store.dir, 'state', 'review.json');

export function readReviewState(store) {
  try { return JSON.parse(fs.readFileSync(reviewStateFile(store), 'utf8')); } catch { return { version: 1 }; }
}

function writeReviewState(store, patch) {
  const file = reviewStateFile(store);
  const next = { ...readReviewState(store), version: 1, ...patch };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
}

/** The person ran a review: no reminder for the next week. */
export function markReviewed(store, now) { writeReviewState(store, { reviewed_at: now().toISOString() }); }

/**
 * SessionStart: one short line suggesting /mnemos:review when at least REMINDER_MIN things wait,
 * at most once every REMINDER_EVERY_DAYS on this machine. Showing it counts as the week's
 * reminder: whether the person acts on it or ignores it, it doesn't come back that week. A review
 * resets the week too. Off with .mnemos/config.json {"review_reminder": false}.
 * Returns the line or null.
 */
export function reviewReminder(store, { now = () => new Date(), count } = {}) {
  if (!readConfig(store).reviewReminder) return null;
  const st = readReviewState(store);
  const last = [st.reminded_at, st.reviewed_at].filter(Boolean).sort().pop();
  if (last && now().getTime() - Date.parse(last) < REMINDER_EVERY_DAYS * DAY) return null;
  const n = count ?? reviewFindings(store, { now }).counted;
  if (n < REMINDER_MIN) return null;
  writeReviewState(store, { reminded_at: now().toISOString() });
  return `Mnemos: ${n} things in the project memory could use a look. Run /mnemos:review when convenient (this reminder won't repeat this week).`;
}
