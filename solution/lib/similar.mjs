// Do two instructions concern the same behaviour? Used by /mnemos:review to decide which pairs are
// worth a person's time. (remember keeps its looser test in store.mjs: Claude judges those matches
// on the spot, so a false one costs nothing.)
//
// Mnemos doesn't understand meaning (no model, no embeddings), so this is deliberately strict and
// only picks candidates; Claude reads them and judges intent. What counts is what each one asks to
// be done. Sharing a folder, a command or everyday words is not evidence:
//   - words naming where the rule applies (its folders, the shared command) are ignored
//   - generic words (file, page, project…) and directive words (use, never, always…) are ignored
//   - then either most of what one asks is also in the other, or they pick different values for the
//     same choice (tabs/spaces, npm/yarn, another number)
// Scope is only used to rule pairs out: rules for unrelated folders can't clash.

import { globBase } from './lifecycle.mjs';

const tokens = (s) => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 || /^\d+$/.test(w));
/** Enough to match "indent/indentation", "generated/generate", "files/file". */
const stem = (w) => (/^\d+$/.test(w) ? w : w.replace(/(ations?|ings?|ed|es|s)$/, (m, _s, _o, all) => (all.length - m.length >= 3 ? '' : m)).replace(/e$/, ''));
const set = (s) => new Set(tokens(s).map(stem));

const IGNORED = set([
  'anything everything something the and for with without that this these those from into onto when then than before after only also each every here there them they what which who how why its our you your all any are was were will not don dont',
  'use using used always never must should shall can may keep make sure prefer avoid run running do does',
  'file files page pages web site folder folders directory project code new thing things',
].join(' '));

/** Choices where naming different members is a real disagreement. */
const CHOICES = ['tabs spaces', 'npm yarn pnpm bun', 'kebab camel pascal snake', 'rebase merge squash', 'single double'].map((g) => set(g));

function read(text, place) {
  const all = [...set(text)];
  const choices = CHOICES.map((g) => all.filter((w) => g.has(w)));
  const inChoice = new Set(choices.flat());
  const numbers = all.filter((w) => /^\d+$/.test(w));
  const core = new Set(all.filter((w) => !IGNORED.has(w) && !place.has(w) && !inChoice.has(w) && !/^\d+$/.test(w)));
  return { core, choices, numbers };
}

const differ = (a, b) => a.length > 0 && b.length > 0 && !a.some((w) => b.includes(w));

function compare(x, y) {
  const shared = [...x.core].filter((w) => y.core.has(w)).length;
  const smaller = Math.min(x.core.size, y.core.size);
  const choiceClash = x.choices.some((c, i) => differ(c, y.choices[i]));
  if (choiceClash && (shared >= 1 || smaller === 0)) return 'a different choice for the same thing';
  if (differ(x.numbers, y.numbers) && shared >= 1 && shared / smaller >= 0.6) return 'a different value for the same thing';
  if (shared >= 2 && shared / smaller >= 0.6) return 'they ask for much the same thing';
  if (shared >= 1 && shared === x.core.size && shared === y.core.size && !choiceClash) return 'they ask for much the same thing';
  return null;
}

/** Could both rules apply to the same work? Only path-only scopes can be shown not to. */
function canMeet(a, b) {
  const pathsOnly = (s) => !s.global && s.paths.length > 0 && !s.commands.length && !s.tasks.length;
  if (!pathsOnly(a) || !pathsOnly(b)) return true;
  const inside = (p, q) => !p || p === q || q.startsWith(`${p}/`);
  return a.paths.some((p) => b.paths.some((q) => inside(globBase(p), globBase(q)) || inside(globBase(q), globBase(p))));
}

/** Two memories. Returns why they are a candidate pair, or null. */
export function sameConcern(a, b) {
  if (!canMeet(a.scope, b.scope)) return null;
  const sharedCommands = a.scope.commands.filter((c) => b.scope.commands.some((d) => d === c || d.startsWith(`${c} `) || c.startsWith(`${d} `)));
  const place = set([...a.scope.paths, ...b.scope.paths, ...sharedCommands].join(' '));
  return compare(read(a.statement, place), read(b.statement, place));
}

/** A memory and a hand-written line (which has no scope). */
export function lineConcerns(memory, line) {
  const place = set(memory.scope.paths.join(' '));
  return compare(read(memory.statement, place), read(line, place));
}
