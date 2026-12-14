// Job 5: the person's own, hand-written instructions. Mnemos only reads them, never edits them:
//   - lines that point at something that no longer exists (a path, an npm script, an @import)
//     -> flagged once, so Claude can tell the person and propose a fix
//   - lines that say something close to a new memory -> shown to Claude when it saves the memory,
//     so it can judge whether they agree or contradict (Mnemos doesn't judge meaning)
//
// Sources: CLAUDE.md (outside the Mnemos section), .claude/CLAUDE.md, CLAUDE.local.md and
// .claude/rules/**/*.md except .claude/rules/mnemos/ (Mnemos's own renderings).

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseBlock, RULES_DIR } from './render.mjs';
import { globBase } from './lifecycle.mjs';

const MAX_FILES = 50;
const MAX_BYTES = 256 * 1024;

const readText = (f) => { try { const st = fs.statSync(f); return st.isFile() && st.size <= MAX_BYTES ? fs.readFileSync(f, 'utf8').replace(/^﻿/, '') : null; } catch { return null; } };
const relOf = (root, f) => path.relative(root, f).split(path.sep).join('/');

/** The person's instruction files: [{ file (project-relative), lines: [{ n, text }] }]. */
export function handWrittenInstructions(root) {
  const files = [];
  for (const f of ['CLAUDE.md', path.join('.claude', 'CLAUDE.md'), 'CLAUDE.local.md']) files.push(path.join(root, f));
  const rulesRoot = path.join(root, '.claude', 'rules');
  const mine = path.join(root, ...RULES_DIR.split('/'));
  const stack = [rulesRoot];
  while (stack.length && files.length < MAX_FILES) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (p !== mine) stack.push(p); } else if (e.isFile() && e.name.endsWith('.md')) files.push(p);
    }
  }
  const out = [];
  for (const f of files) {
    let text = readText(f);
    if (text == null) continue;
    const block = parseBlock(text);
    if (block) text = text.slice(0, block.start) + '\n'.repeat((text.slice(block.start, block.end).match(/\n/g) || []).length) + text.slice(block.end);
    out.push({ file: relOf(root, f), lines: contentLines(text) });
  }
  return out;
}

/** Lines that are instructions: no frontmatter, code fences or HTML comments. */
function contentLines(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  let fence = false;
  let comment = false;
  let i = 0;
  if (lines[0] === '---') { i = lines.indexOf('---', 1) + 1 || 0; }
  for (; i < lines.length; i++) {
    const t = lines[i];
    if (/^\s*(```|~~~)/.test(t)) { fence = !fence; continue; }
    if (fence) continue;
    if (comment) { if (t.includes('-->')) comment = false; continue; }
    if (/^\s*<!--/.test(t)) { if (!t.includes('-->')) comment = true; continue; }
    if (t.trim()) out.push({ n: i + 1, text: t.trim() });
  }
  return out;
}

// ---------------------------------------------------------------- outdated references

const EXT_RE = /\.[A-Za-z0-9]{1,8}$/;

/**
 * Paths and scripts a line names: backticked paths (`scripts/deploy.sh`, `site/web-templates/`),
 * relative Markdown links, @imports of files, and `npm|pnpm|yarn run <script>`.
 * To stay clear of branch names (feature/x) and MIME types (text/html), a path without a file
 * extension or trailing slash is only checked when its first folder exists.
 */
export function referencesIn(line) {
  const refs = [];
  for (const m of line.matchAll(/`([^`]+)`/g)) {
    const span = m[1].trim();
    const script = /^(?:npm|pnpm|yarn)\s+run\s+([\w:.-]+)/.exec(span);
    if (script) { refs.push({ type: 'npm_script', value: script[1] }); continue; }
    if (/\s/.test(span)) continue;
    refs.push({ type: 'path', value: span, strict: false });
  }
  for (const m of line.matchAll(/\]\(([^)\s#]+)(?:#[^)]*)?\)/g)) refs.push({ type: 'path', value: m[1], strict: true, link: true });
  for (const m of line.matchAll(/(?:^|\s)@((?:\.{1,2}\/)?[\w.-]+(?:\/[\w.-]+)*\.(?:md|txt|json|ya?ml))\b/g)) refs.push({ type: 'path', value: m[1], strict: true, link: true });
  return refs;
}

function cleanPath(v) {
  let p = v.replace(/[.,;:!?]+$/, '').replace(/:\d+(?::\d+)?$/, ''); // trailing punctuation, file.ts:42
  if (/^[a-z][a-z0-9+.-]*:/i.test(p) || /^(\/|~|\$|<|-|@|\\\\)/.test(p) || /^[A-Za-z]:[\\/]/.test(p)) return null; // URLs, absolute, vars
  if (p.includes('..') && !p.startsWith('../') && !p.startsWith('./')) return null;
  p = p.replace(/^\.\//, '');
  if (!p.includes('/') && !EXT_RE.test(p)) return null;
  return p;
}

/** Hand-written lines that name something that is gone: [{ file, line, text, missing: [..] }]. */
export function staleInstructions(root, { probe }) {
  const out = [];
  for (const src of handWrittenInstructions(root)) {
    const dir = path.posix.dirname(src.file);
    for (const { n, text } of src.lines) {
      const missing = [];
      for (const r of referencesIn(text)) {
        if (r.type === 'npm_script') {
          const s = probe.npmScripts();
          if (s && !Object.prototype.hasOwnProperty.call(s, r.value)) missing.push(`package.json has no script "${r.value}"`);
          continue;
        }
        let p = cleanPath(r.value);
        if (!p) continue;
        if (r.link && dir !== '.') p = path.posix.normalize(path.posix.join(dir, p));
        if (p.startsWith('../')) continue; // outside the project
        const base = /[*?{[]/.test(p) ? globBase(p) : p.replace(/\/+$/, '');
        if (!base) continue;
        const loose = !r.strict && !EXT_RE.test(base.split('/').pop()) && !p.endsWith('/');
        if (loose && !probe.exists(base.split('/')[0])) continue;
        if (!base.includes('/') && !r.link && !probe.exists(base)) {
          // a bare file name (`package.json`): it may live anywhere, only the root is certain
          if (base !== 'package.json' && !/^(README|CHANGELOG|LICENSE)/i.test(base)) continue;
        }
        if (!probe.exists(base)) missing.push(`\`${base}\` no longer exists`);
      }
      if (missing.length) out.push({ file: src.file, line: n, text: text.slice(0, 200), missing: [...new Set(missing)] });
    }
  }
  return out;
}

/** A stable fingerprint, so the same outdated line is raised once per machine. */
export function fingerprint(item) {
  return createHash('sha256').update(`${item.file}\n${item.text}\n${item.missing.join('|')}`).digest('hex').slice(0, 16);
}

// ---------------------------------------------------------------- possibly conflicting lines

const STOP = new Set('the and for with that this from into when then than use not never always all any are was were will should must can our you your its it don dont only also before after each every here there them they what which who how why'.split(' '));
const words = (s) => new Set(String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w)));

/**
 * Hand-written lines close to a statement: same subject, maybe the same or the opposite rule.
 * Mnemos can't tell which: it only finds them, Claude reads them.
 */
export function relatedInstructions(root, statement, { limit = 3 } = {}) {
  const a = words(statement);
  if (a.size < 2) return [];
  const out = [];
  for (const src of handWrittenInstructions(root)) {
    for (const { n, text } of src.lines) {
      if (/^#/.test(text)) continue;
      const b = words(text);
      let shared = 0;
      for (const w of a) if (b.has(w)) shared++;
      const sim = shared / (a.size + b.size - shared || 1);
      if (shared >= 2 && sim >= 0.2) out.push({ file: src.file, line: n, text: text.slice(0, 200), similarity: Math.round(sim * 100) / 100 });
    }
  }
  return out.sort((x, y) => y.similarity - x.similarity).slice(0, limit);
}
