// The Mnemos store: one JSON file per memory under <project>/.mnemos/memories/.
//
//   <project>/.mnemos/
//     meta.json              store format version
//     memories/<id>.json     shared memories: commit these, they are the project's knowledge
//     local/<id>.json        local memories (visibility "local"): personal facts, never committed
//     state/                 local only (gitignored): delivery stats, session journals
//     .gitignore             keeps local/, state/ and temp files out of git
//
// Every write: redact -> normalise -> validate -> check for secrets once more -> atomic write.
// Every memory carries schema_version (format), revision (edit counter) and history (what
// changed, when, why). Updates can pass expectedRevision to refuse lost updates.

import fs from 'node:fs';
import path from 'node:path';
import { newId, isValidId } from './ids.mjs';
import { redactDeep, containsSecret } from './redact.mjs';
import { resolveProjectRootInfo, storeDirFor, PLUGIN_DIR } from './paths.mjs';
import {
  SCHEMA_VERSION, KINDS, STATUSES, VISIBILITIES, LIMITS, buildMemory, validateMemory, migrateMemory, canTransition, pushHistory,
  normalizeScope, normalizeUntil, normalizeAnchors, normalizeEnforcement,
} from './schema.mjs';
import { scopeApplies } from './scope.mjs';

export const STORE_VERSION = 1;
const GITIGNORE_LINES = ['local/', 'state/', '*.tmp'];
const GITIGNORE = `# Written by Mnemos. memories/ is shared knowledge: commit it. local/ and state/ stay on this machine.\n${GITIGNORE_LINES.join('\n')}\n`;

export class MnemosError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'MnemosError';
    this.code = code; // invalid | not_found | conflict | transition | secret | corrupt | unsupported
    this.details = details;
  }
}

// ---------------------------------------------------------------- file helpers

function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

/** Write to a temp file in the same folder, then rename over the target: readers never see half a file. */
function writeFileAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      // Windows: a reader or a virus scanner can hold the file for a moment.
      if (attempt < 5 && (e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES')) { sleepMs(20 * (attempt + 1)); continue; }
      try { fs.unlinkSync(tmp); } catch { /* already gone */ }
      throw e;
    }
  }
}

const toJson = (v) => `${JSON.stringify(v, null, 2)}\n`;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
}

// ---------------------------------------------------------------- overlap scoring

const STOP = new Set('the and for with that this from into when then than use not never always all any are was were will should must can our you your its it'.split(' '));
function words(s) {
  return new Set(String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w)));
}
function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter);
}
function sharedScope(a, b) {
  const shared = [];
  if (a.global && b.global) shared.push('global');
  for (const p of a.paths) if (b.paths.includes(p)) shared.push(`path ${p}`);
  for (const c of a.commands) if (b.commands.some((d) => d === c || d.startsWith(`${c} `) || c.startsWith(`${d} `))) shared.push(`command ${c}`);
  for (const t of a.tasks) if (b.tasks.includes(t)) shared.push(`task ${t}`);
  return shared;
}

/**
 * Do two memories (normalized scopes) possibly say the same thing? Similar wording, or a shared
 * scope with some wording in common. Returns { similarity, shared } or null. Used by remember
 * (findOverlaps) and by review, so both use the same thresholds.
 */
export function overlapBetween(a, b) {
  const similarity = jaccard(words(a?.statement), words(b?.statement));
  const shared = sharedScope(a.scope, b.scope);
  if (similarity >= 0.5 || (shared.length && similarity >= 0.2)) return { similarity: Math.round(similarity * 100) / 100, shared };
  return null;
}

// ---------------------------------------------------------------- the store

/**
 * Opens the store of a project. Nothing is written until the first change (or init()).
 * The project root comes from resolveProjectRootInfo (lib/paths.mjs), the same rule hooks use:
 * an existing .mnemos/ above the start folder, else the git root, else the start folder.
 * Options: projectDir (start folder), env, platform, now() for tests.
 */
export function openStore({ projectDir, env = process.env, platform = process.platform, now = () => new Date(), pluginDir = PLUGIN_DIR, homeDir } = {}) {
  const rootInfo = resolveProjectRootInfo({ projectDir, env, platform, ...(homeDir !== undefined ? { homeDir } : {}) });
  const root = rootInfo.root;
  const dir = storeDirFor(root, { env, platform, pluginDir });
  const memDir = path.join(dir, 'memories');
  const localDir = path.join(dir, 'local');
  const stateDir = path.join(dir, 'state');
  const dirOf = (visibility) => (visibility === 'local' ? localDir : memDir);
  const checkId = (id) => {
    if (!isValidId(id)) throw new MnemosError('invalid', `"${id}" is not a Mnemos id (expected something like mn_20261213_4fa91c)`);
  };
  /** Where a memory lives now (shared or local folder), or where a new shared one would go. */
  const fileOf = (id) => {
    checkId(id);
    const local = path.join(localDir, `${id}.json`);
    return fs.existsSync(local) ? local : path.join(memDir, `${id}.json`);
  };
  const exists = (id) => { checkId(id); return fs.existsSync(path.join(memDir, `${id}.json`)) || fs.existsSync(path.join(localDir, `${id}.json`)); };
  const redactOpts = { env };

  function init() {
    fs.mkdirSync(memDir, { recursive: true });
    fs.mkdirSync(stateDir, { recursive: true });
    const metaFile = path.join(dir, 'meta.json');
    if (!fs.existsSync(metaFile)) writeFileAtomic(metaFile, toJson({ store_version: STORE_VERSION, schema_version: SCHEMA_VERSION, created_at: now().toISOString() }));
    else {
      const meta = readJson(metaFile);
      if (meta.store_version > STORE_VERSION) throw new MnemosError('unsupported', `this .mnemos store was written by a newer Mnemos (store version ${meta.store_version})`);
    }
    ensureGitignore();
    return dir;
  }

  /** Keeps local/ and state/ out of git, also in stores made by an older Mnemos. */
  function ensureGitignore() {
    const gi = path.join(dir, '.gitignore');
    if (!fs.existsSync(gi)) { writeFileAtomic(gi, GITIGNORE); return; }
    const text = fs.readFileSync(gi, 'utf8');
    const have = new Set(text.split(/\r?\n/).map((l) => l.trim()));
    const missing = GITIGNORE_LINES.filter((l) => !have.has(l));
    if (missing.length) writeFileAtomic(gi, `${text.replace(/\s*$/, '')}\n${missing.join('\n')}\n`);
  }

  /** The last gate before disk: redact, validate, and refuse if anything secret-looking survived. */
  function persist(memory) {
    const { value, findings } = redactDeep(memory, redactOpts);
    const problems = validateMemory(value);
    if (problems.length) throw new MnemosError('invalid', `memory ${memory.id} is not valid: ${problems.join('; ')}`, problems);
    const text = toJson(value);
    if (containsSecret(text, redactOpts)) throw new MnemosError('secret', 'refused to write: the memory still looks like it holds a secret');
    init();
    const target = path.join(dirOf(value.visibility), `${value.id}.json`);
    if (value.visibility === 'local') {
      fs.mkdirSync(localDir, { recursive: true });
      // Never write a personal memory unless git is told to ignore it.
      if (!fs.readFileSync(path.join(dir, '.gitignore'), 'utf8').split(/\r?\n/).some((l) => l.trim() === 'local/')) {
        throw new MnemosError('invalid', 'refused to write a local memory: .mnemos/.gitignore does not ignore local/');
      }
    }
    const previous = fileOf(value.id);
    writeFileAtomic(target, text);
    if (previous !== target && fs.existsSync(previous)) fs.unlinkSync(previous); // visibility changed: move
    return { memory: value, findings };
  }

  function load(id) {
    const file = fileOf(id);
    if (!fs.existsSync(file)) return null;
    let raw;
    try { raw = readJson(file); } catch (e) { throw new MnemosError('corrupt', `${path.basename(file)} is not valid JSON: ${e.message}`); }
    let res;
    try { res = migrateMemory(raw); } catch (e) { throw new MnemosError('unsupported', `${path.basename(file)}: ${e.message}`); }
    return res.memory;
  }

  function mustLoad(id) {
    const m = load(id);
    if (!m) throw new MnemosError('not_found', `no memory ${id}`);
    return m;
  }

  function checkRevision(m, expectedRevision) {
    if (expectedRevision !== undefined && expectedRevision !== null && m.revision !== expectedRevision) {
      throw new MnemosError('conflict', `memory ${m.id} is at revision ${m.revision}, not ${expectedRevision}: read it again before changing it`, { revision: m.revision });
    }
  }

  /** Shortens free text. Filtering comes first: a secret cut in half would no longer be recognised. */
  const clip = (text, max) => redactDeep(String(text), redactOpts).value.slice(0, max);

  function bump(m, event, reason, changes) {
    const at = now().toISOString();
    m.revision += 1;
    m.updated_at = at;
    const entry = { rev: m.revision, at, event, reason: reason ? clip(reason, LIMITS.reason) : null };
    if (changes?.length) entry.changes = changes;
    pushHistory(m, entry);
  }

  // ------------------------------------------------------------ create / read

  /**
   * Creates a memory from Claude's input. Returns { memory, redactions } where redactions names
   * the kinds of secret that were removed (never the values).
   */
  function create(input, { session = null } = {}) {
    const { value: clean, findings } = redactDeep(input, redactOpts);
    let id;
    do { id = newId(now()); } while (exists(id));
    const { memory, errors } = buildMemory(clean, { id, now: now(), session });
    if (errors.length) throw new MnemosError('invalid', `memory not saved: ${errors.join('; ')}`, errors);
    const res = persist(memory);
    return { memory: res.memory, redactions: [...new Set([...findings, ...res.findings])] };
  }

  function get(id) {
    return load(id);
  }

  /**
   * Lists memories. Filters: status (string or list; default: everything), kind, at (a moment
   * {path, command, text} to keep only memories whose scope applies there).
   * Returns { memories, problems } — unreadable files are reported, not fatal.
   */
  function list({ status, kind, at } = {}) {
    const memories = [];
    const problems = [];
    const statuses = status ? [].concat(status) : null;
    const names = [memDir, localDir].flatMap((d) => (fs.existsSync(d) ? fs.readdirSync(d) : []));
    for (const name of [...new Set(names)].sort()) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (!isValidId(id)) { problems.push({ file: name, error: 'not a Mnemos memory file name' }); continue; }
      let m;
      try { m = load(id); } catch (e) { problems.push({ file: name, error: e.message }); continue; }
      if (statuses && !statuses.includes(m.lifecycle.status)) continue;
      if (kind && m.kind !== kind) continue;
      if (at && !scopeApplies(m.scope, at, { projectRoot: root, platform })) continue;
      memories.push(m);
    }
    memories.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    return { memories, problems };
  }

  // ------------------------------------------------------------ update

  const EDITABLE = ['kind', 'visibility', 'statement', 'rationale', 'scope', 'until', 'anchors', 'enforcement'];

  /**
   * Changes the content of a memory. Patch keys: kind, statement, rationale, scope, until,
   * anchors, enforcement (level, match, block_after). Status changes go through setStatus /
   * supersede; id, source, history and timestamps can't be patched.
   */
  function update(id, patch, { expectedRevision, reason } = {}) {
    if (!patch || typeof patch !== 'object') throw new MnemosError('invalid', 'patch must be an object');
    const unknown = Object.keys(patch).filter((k) => !EDITABLE.includes(k));
    if (unknown.length) throw new MnemosError('invalid', `cannot patch ${unknown.join(', ')}; editable: ${EDITABLE.join(', ')}`);
    const m = mustLoad(id);
    checkRevision(m, expectedRevision);
    const { value: p } = redactDeep(patch, redactOpts);
    const errors = [];
    const changes = [];
    if ('kind' in p) { if (!KINDS.includes(p.kind)) errors.push(`kind: one of ${KINDS.join(', ')}`); else m.kind = p.kind; changes.push('kind'); }
    if ('visibility' in p) { if (!VISIBILITIES.includes(p.visibility)) errors.push(`visibility: one of ${VISIBILITIES.join(', ')}`); else m.visibility = p.visibility; changes.push('visibility'); }
    if ('statement' in p) {
      const s = typeof p.statement === 'string' ? p.statement.trim() : '';
      if (!s || s.length > LIMITS.statement) errors.push('statement: required text'); else m.statement = s;
      changes.push('statement');
    }
    if ('rationale' in p) { m.rationale = typeof p.rationale === 'string' && p.rationale.trim() ? p.rationale.trim() : null; changes.push('rationale'); }
    if ('scope' in p) {
      const merged = { ...m.scope, ...p.scope };
      m.scope = normalizeScope(merged, errors);
      if (!m.scope.global && !m.scope.paths.length && !m.scope.commands.length && !m.scope.tasks.length) errors.push('scope: would apply nowhere');
      changes.push('scope');
    }
    if ('until' in p) { m.lifecycle.until = normalizeUntil(p.until, errors); changes.push('until'); }
    if ('anchors' in p) { m.anchors = normalizeAnchors(p.anchors, errors); changes.push('anchors'); }
    if ('enforcement' in p) {
      const merged = { ...m.enforcement, ...p.enforcement, violations: m.enforcement.violations };
      m.enforcement = normalizeEnforcement(merged, errors);
      changes.push('enforcement');
    }
    if (errors.length) throw new MnemosError('invalid', `memory not changed: ${errors.join('; ')}`, errors);
    bump(m, 'updated', reason, changes);
    return persist(m).memory;
  }

  // ------------------------------------------------------------ lifecycle

  /** Moves a memory to another status (see TRANSITIONS). Use supersede() for "superseded". */
  function setStatus(id, to, { reason, expectedRevision } = {}) {
    if (!STATUSES.includes(to)) throw new MnemosError('invalid', `status: one of ${STATUSES.join(', ')}`);
    if (to === 'superseded') throw new MnemosError('invalid', 'use supersede(oldId, newId) so the replacement is recorded');
    const m = mustLoad(id);
    checkRevision(m, expectedRevision);
    const from = m.lifecycle.status;
    if (from === to) return m;
    if (!canTransition(from, to)) throw new MnemosError('transition', `cannot go from ${from} to ${to}`);
    m.lifecycle.status = to;
    m.lifecycle.status_reason = reason ? clip(reason, LIMITS.reason) : null;
    if (from === 'superseded') m.lifecycle.superseded_by = null;
    bump(m, 'status_changed', reason ?? `${from} -> ${to}`);
    return persist(m).memory;
  }

  const retire = (id, opts) => setStatus(id, 'retired', opts);
  const expire = (id, opts) => setStatus(id, 'expired', opts);
  const markStale = (id, opts) => setStatus(id, 'stale', opts);
  const reactivate = (id, opts) => setStatus(id, 'active', opts);

  /** Records that newId replaces oldId: old becomes superseded and points at new, new lists old. */
  function supersede(oldId, newId_, { reason } = {}) {
    if (oldId === newId_) throw new MnemosError('invalid', 'a memory cannot supersede itself');
    const oldM = mustLoad(oldId);
    const newM = mustLoad(newId_);
    if (!canTransition(oldM.lifecycle.status, 'superseded')) throw new MnemosError('transition', `cannot supersede a ${oldM.lifecycle.status} memory`);
    if (newM.lifecycle.status !== 'active') throw new MnemosError('transition', `the replacement ${newId_} is ${newM.lifecycle.status}, not active`);
    oldM.lifecycle.status = 'superseded';
    oldM.lifecycle.superseded_by = newId_;
    oldM.lifecycle.status_reason = reason ? clip(reason, LIMITS.reason) : null;
    bump(oldM, 'superseded', reason ?? `replaced by ${newId_}`);
    if (!newM.lifecycle.supersedes.includes(oldId)) newM.lifecycle.supersedes.push(oldId);
    bump(newM, 'updated', `replaces ${oldId}`, ['supersedes']);
    return { old: persist(oldM).memory, replacement: persist(newM).memory };
  }

  /**
   * Records a broken rule. If the memory is at "remind" with a match and the count reaches
   * block_after, it escalates to "block": the policy Claude set when it recorded the rule.
   */
  function recordViolation(id, { evidence = '', session = null } = {}) {
    const m = mustLoad(id);
    const at = now().toISOString();
    const ev = clip(evidence, LIMITS.evidence);
    m.enforcement.violations = [...m.enforcement.violations, { at, session, evidence: ev }].slice(-LIMITS.violations);
    bump(m, 'violation', ev || null);
    let escalated = false;
    const e = m.enforcement;
    if (e.level === 'remind' && e.match && e.violations.length >= e.block_after) {
      e.level = 'block';
      escalated = true;
      bump(m, 'escalated', `broken ${e.violations.length} times; now blocked`);
    }
    return { memory: persist(m).memory, escalated };
  }

  /** Deletes a memory file for good (when the person asks to forget it). */
  function forget(id) {
    if (!exists(id)) return false;
    fs.unlinkSync(fileOf(id));
    return true;
  }

  // ------------------------------------------------------------ overlaps

  /**
   * Memories that may say the same thing as `candidate` (a memory or create() input): similar
   * wording and/or shared scope. The store only finds them; Claude decides merge / supersede / new.
   */
  function findOverlaps(candidate, { limit = 5, statuses = ['active', 'stale'] } = {}) {
    const errors = [];
    const c = { statement: candidate?.statement, scope: normalizeScope(candidate?.scope ?? {}, errors) };
    const out = [];
    for (const m of list({ status: statuses }).memories) {
      if (candidate?.id && m.id === candidate.id) continue;
      const o = overlapBetween(c, m);
      if (o) out.push({ id: m.id, statement: m.statement, status: m.lifecycle.status, similarity: o.similarity, shared_scope: o.shared });
    }
    return out.sort((a, b) => b.similarity - a.similarity).slice(0, limit);
  }

  // ------------------------------------------------------------ local stats (not committed)

  function readStats() {
    const f = path.join(stateDir, 'stats.json');
    try { return readJson(f); } catch { return { version: 1, since: now().toISOString(), memories: {} }; }
  }

  /**
   * Since when this machine has been counting deliveries (stats are local, not committed). A
   * fresh clone has no history, so "never delivered" means nothing before this. null: not yet.
   */
  function statsSince() {
    const f = path.join(stateDir, 'stats.json');
    let st;
    try { st = fs.statSync(f); } catch { return null; }
    try { const s = readJson(f).since; if (s) return s; } catch { /* unreadable: use the file time */ }
    return (st.birthtimeMs ? st.birthtime : st.mtime).toISOString();
  }

  /** Counts that a memory reached Claude. Kept in state/ so it doesn't churn committed files. */
  function recordDelivery(id, { via = 'unknown' } = {}) {
    if (!isValidId(id)) return;
    init();
    const stats = readStats();
    if (!stats.since) stats.since = statsSince() ?? now().toISOString(); // files from before "since" existed
    const s = stats.memories[id] ?? { delivered: 0, last_delivered: null, via: {} };
    s.delivered += 1;
    s.last_delivered = now().toISOString();
    s.via[via] = (s.via[via] ?? 0) + 1;
    stats.memories[id] = s;
    writeFileAtomic(path.join(stateDir, 'stats.json'), toJson(stats));
  }

  function stats(id) {
    const all = readStats().memories;
    return id ? all[id] ?? null : all;
  }

  return {
    root, rootInfo, dir, hasStore: () => fs.existsSync(dir), init,
    create, get, list, update,
    setStatus, retire, expire, markStale, reactivate, supersede,
    recordViolation, forget, findOverlaps,
    recordDelivery, stats, statsSince,
  };
}
