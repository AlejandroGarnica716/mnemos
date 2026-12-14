// Job 2: know when a memory stops applying. Hooks observe facts about the project; this module
// checks them, nothing here interprets meaning.
//
//   End condition met (until)        -> the memory EXPIRES. Claude wrote the condition when it
//                                       recorded the memory, so applying it is not a judgement.
//   Something it depends on is gone  -> the memory becomes STALE: no longer applied, and Claude is
//                                       asked once to update, retire or restore it. If the thing
//                                       comes back (another branch, a revert), it is active again.
//
// What a memory depends on: its explicit anchors (a path, a code symbol, an npm script, a text such
// as a config key in a file) and, implicitly, its scope: the folders its path globs point at and
// the scripts its `npm run <x>` commands name.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { findGit } from './git.mjs';

/** The status reason Mnemos gives a memory it flags itself; only those are restored automatically. */
export const STALE_PREFIX = 'Depends on something that is gone: ';
const MAX_READ = 1024 * 1024;
const MAX_WALK = 3000;
const SKIP_DIRS = new Set(['.git', '.mnemos', 'node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.venv', '__pycache__']);

// ---------------------------------------------------------------- facts about the project

/** File-system facts, relative to the project root, cached for one run. */
export function projectProbe(root) {
  const cache = new Map();
  const abs = (rel) => path.join(root, ...String(rel).replace(/^\/+/, '').split('/'));
  const read = (rel) => {
    if (!cache.has(rel)) {
      let text = null;
      try { const st = fs.statSync(abs(rel)); if (st.isFile() && st.size <= MAX_READ) text = fs.readFileSync(abs(rel), 'utf8').replace(/^﻿/, ''); } catch { /* missing */ }
      cache.set(rel, text);
    }
    return cache.get(rel);
  };
  let scripts;
  return {
    exists: (rel) => fs.existsSync(abs(rel)),
    read,
    /** package.json scripts at the project root, or null without a package.json. */
    npmScripts() {
      if (scripts === undefined) {
        try { scripts = JSON.parse(read('package.json') ?? 'null')?.scripts ?? (read('package.json') === null ? null : {}); } catch { scripts = {}; }
      }
      return scripts;
    },
    /** Does an identifier appear as a whole word in a file, or any file under a folder? */
    hasSymbol(symbol, inRel = '') {
      const re = new RegExp(`(?<![\\w$])${symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w$])`);
      const start = abs(inRel || '.');
      let st;
      try { st = fs.statSync(start); } catch { return false; }
      if (st.isFile()) return re.test(read(inRel) ?? '');
      const stack = [start];
      let seen = 0;
      while (stack.length && seen < MAX_WALK) {
        const dir = stack.pop();
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const e of entries) {
          if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) stack.push(path.join(dir, e.name)); continue; }
          if (!e.isFile() || ++seen > MAX_WALK) continue;
          try {
            const p = path.join(dir, e.name);
            if (fs.statSync(p).size > MAX_READ) continue;
            const text = fs.readFileSync(p, 'utf8');
            if (!text.includes('\u0000') && re.test(text)) return true;
          } catch { /* unreadable */ }
        }
      }
      return false;
    },
  };
}

/** Git facts, cached for one run. Every answer is a fact or null ("can't tell"), never a guess. */
export function projectGit(root, { timeout = 3000 } = {}) {
  const cache = new Map();
  const git = findGit({ root });
  const run = (...args) => {
    const key = args.join('\u0000');
    if (!cache.has(key)) {
      let out = null;
      try {
        const r = git === null ? { status: 1 } : spawnSync(git, args, { cwd: root, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
        out = r.status === 0 ? r.stdout.trim() : null;
      } catch { out = null; }
      cache.set(key, out);
    }
    return cache.get(key);
  };
  const ref = (name) => run('rev-parse', '-q', '--verify', `${name}^{commit}`);
  function defaultBranch() {
    const head = run('symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD');
    if (head) return head;
    for (const b of ['main', 'master']) if (ref(`refs/heads/${b}`)) return b;
    return null;
  }
  return {
    available: () => run('rev-parse', '--is-inside-work-tree') === 'true',
    tagExists: (tag) => Boolean(ref(`refs/tags/${tag}`)),
    /**
     * Has `branch` been merged into the default branch? Facts used, in order:
     *   - the branch exists: its tip is in the default branch, and either a merge commit brought
     *     it in or its tip was committed after the memory was made (a branch that merely starts
     *     at the default branch has nothing merged yet);
     *   - the branch is gone: a commit on the default branch names it ("Merge pull request … from x/branch").
     * Otherwise null: not known.
     */
    branchMerged(branch, sinceIso) {
      const base = defaultBranch();
      if (!base || base === branch || base.endsWith(`/${branch}`)) return null;
      const tip = ref(`refs/heads/${branch}`) || ref(`refs/remotes/origin/${branch}`);
      if (tip) {
        if (run('merge-base', '--is-ancestor', tip, base) === null) return { merged: false };
        const merges = run('log', base, '--merges', '--format=%P', '-n', '500') || '';
        if (merges.split('\n').some((l) => l.split(' ').slice(1).includes(tip))) return { merged: true, how: `${branch} was merged into ${base}` };
        const when = Number(run('show', '-s', '--format=%ct', tip));
        if (when && sinceIso && when * 1000 > Date.parse(sinceIso)) return { merged: true, how: `${branch} is now part of ${base}` };
        return { merged: false };
      }
      const named = run('log', base, '-F', `--grep=${branch}`, '--format=%h', '-n', '1');
      return named ? { merged: true, how: `${base} has a commit merging ${branch} (the branch itself is gone)` } : null;
    },
  };
}

// ---------------------------------------------------------------- checks

/** Is the memory's end condition met? { met: true|false|null, fact } — null when it can't be told. */
export function checkUntil(m, { probe, git, now, useGit = true }) {
  const u = m.lifecycle.until;
  if (!u) return { met: false };
  switch (u.type) {
    case 'date': return Date.parse(u.value) <= now().getTime() ? { met: true, fact: `the date ${u.value} has passed` } : { met: false };
    case 'file_exists': return probe.exists(u.value) ? { met: true, fact: `${u.value} now exists` } : { met: false };
    case 'file_absent': return probe.exists(u.value) ? { met: false } : { met: true, fact: `${u.value} no longer exists` };
    case 'file_contains': {
      const t = probe.read(u.value);
      return t !== null && t.includes(u.pattern) ? { met: true, fact: `${u.value} now contains \`${u.pattern}\`` } : { met: false };
    }
    case 'file_lacks': {
      const t = probe.read(u.value);
      if (t === null) return { met: true, fact: `${u.value} no longer exists, so it no longer contains \`${u.pattern}\`` };
      return t.includes(u.pattern) ? { met: false } : { met: true, fact: `${u.value} no longer contains \`${u.pattern}\`` };
    }
    case 'tag_exists':
      if (!useGit) return { met: null };
      return git.tagExists(u.value) ? { met: true, fact: `the tag ${u.value} exists` } : { met: false };
    case 'branch_merged': {
      if (!useGit) return { met: null };
      const r = git.branchMerged(u.value, m.created_at);
      return r?.merged ? { met: true, fact: r.how } : { met: r ? false : null };
    }
    default: return { met: null };
  }
}

/** Literal folder a glob points into: "site/web-templates/**" -> "site/web-templates"; "*.md" -> "". */
export function globBase(glob) {
  const parts = glob.replace(/^\//, '').split('/');
  const base = [];
  for (const p of parts) { if (/[*?{[]/.test(p)) break; base.push(p); }
  return base.join('/');
}

/**
 * What the memory depends on that is gone: a list of short, factual descriptions.
 * Options: symbols (search code; slower), so hooks after a tool call can skip it.
 */
export function checkAnchors(m, { probe, symbols = true }) {
  const missing = [];
  for (const a of m.anchors) {
    if (a.type === 'path' && !probe.exists(a.value)) missing.push(`${a.value} no longer exists`);
    if (a.type === 'npm_script') {
      const s = probe.npmScripts();
      if (!s) missing.push(`there is no package.json for the script "${a.value}"`);
      else if (!Object.prototype.hasOwnProperty.call(s, a.value)) missing.push(`package.json no longer has the script "${a.value}"`);
    }
    if (a.type === 'text') {
      const t = probe.read(a.in);
      if (t === null) missing.push(`${a.in} no longer exists`);
      else if (!t.includes(a.value)) missing.push(`${a.in} no longer contains \`${a.value}\``);
    }
    if (a.type === 'symbol' && symbols && !probe.hasSymbol(a.value, a.in)) missing.push(`the symbol ${a.value} is no longer found${a.in ? ` in ${a.in}` : ''}`);
    // a "command" anchor names a tool; a tool missing on one machine doesn't make a memory wrong.
  }

  // Implicit: the folders its scope points at, all of them gone.
  const bases = m.scope.paths.map(globBase).filter(Boolean);
  if (bases.length && bases.length === m.scope.paths.length && bases.every((b) => !probe.exists(b))) {
    missing.push(`${bases.join(', ')} ${bases.length === 1 ? 'no longer exists' : 'no longer exist'} (where it applies)`);
  }
  // Implicit: `npm run <script>` / `pnpm run` / `yarn run` in its scope.
  for (const c of m.scope.commands) {
    const t = c.split(' ');
    if (['npm', 'pnpm', 'yarn'].includes(t[0]) && t[1] === 'run' && t[2]) {
      const s = probe.npmScripts();
      const has = s && Object.keys(s).some((k) => k.toLowerCase() === t[2]);
      const anchored = m.anchors.some((a) => a.type === 'npm_script' && a.value.toLowerCase() === t[2]);
      if (!has && !anchored) missing.push(`package.json no longer has the script "${t[2]}" (where it applies)`);
    }
  }
  return [...new Set(missing)];
}

// ---------------------------------------------------------------- apply

/**
 * Checks every active or stale memory and applies the facts through the store. Returns
 *   { expired: [{memory, fact}], stale: [{memory, missing}], restored: [{memory}], waiting: [memory] }
 * waiting: memories that were already stale (flagged earlier, still waiting for a decision).
 * Options: git (check branches/tags; needs a git call), symbols (search code).
 */
export function runLifecycle(store, { now = () => new Date(), git: useGit = true, symbols = true } = {}) {
  const probe = projectProbe(store.root);
  const git = projectGit(store.root);
  const out = { expired: [], stale: [], restored: [], waiting: [] };
  const { memories } = store.list({ status: ['active', 'stale'] });
  for (const m of memories) {
    const u = checkUntil(m, { probe, git, now, useGit });
    if (u.met) {
      out.expired.push({ memory: store.expire(m.id, { reason: `End condition met: ${u.fact}` }), fact: u.fact });
      continue;
    }
    const flaggedByMnemos = m.lifecycle.status === 'stale' && (m.lifecycle.status_reason || '').startsWith(STALE_PREFIX);
    if (m.lifecycle.status === 'stale' && !flaggedByMnemos) { out.waiting.push(m); continue; }
    const missing = checkAnchors(m, { probe, symbols });
    if (!symbols && flaggedByMnemos && m.anchors.some((a) => a.type === 'symbol')) { out.waiting.push(m); continue; } // can't tell yet
    if (m.lifecycle.status === 'active' && missing.length) {
      const reason = `${STALE_PREFIX}${missing.join('; ')}`.slice(0, 300);
      out.stale.push({ memory: store.markStale(m.id, { reason }), missing });
    } else if (flaggedByMnemos && !missing.length) {
      out.restored.push({ memory: store.reactivate(m.id, { reason: 'What it depends on exists again.' }) });
    } else if (flaggedByMnemos) {
      out.waiting.push(m);
    }
  }
  return out;
}

/** Shell commands that can change what memories depend on (files, scripts, branches, tags). */
export function mayChangeFacts(families) {
  return families.some((f) => /^(git|npm|pnpm|yarn|rm|rmdir|mv|del|erase|rd|move|remove-item|move-item|rename-item|ren|unlink|pac)\b/.test(f));
}
export const touchesGit = (families) => families.some((f) => /^git\b/.test(f));
