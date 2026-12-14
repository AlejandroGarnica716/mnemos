// The memory model: constants, defaults, normalisation, validation, lifecycle rules, migration.
// solution/schema/memory.schema.json documents the same shape as a JSON Schema; a test keeps the
// two in step.

import { isValidId } from './ids.mjs';
import { normalizeRelativePattern } from './paths.mjs';
import { normalizeFamily, normalizeTask, globToRegExp } from './scope.mjs';

export const SCHEMA_VERSION = 1;

export const KINDS = ['decision', 'rule', 'lesson', 'known_issue'];
/** shared: committed with the project. local: kept on this machine only (personal facts). */
export const VISIBILITIES = ['shared', 'local'];
export const WHO = ['user', 'claude', 'observed'];
export const STATUSES = ['active', 'stale', 'expired', 'superseded', 'retired'];
/** End conditions a hook can check. Prefer project changes over dates: a rule ends when something happens. */
export const UNTIL_TYPES = ['branch_merged', 'tag_exists', 'date', 'file_exists', 'file_absent', 'file_contains', 'file_lacks'];
/** Things a memory depends on; if one disappears, the memory is flagged stale and stops being applied. */
export const ANCHOR_TYPES = ['path', 'symbol', 'npm_script', 'command', 'text'];
export const ENFORCEMENT_LEVELS = ['inform', 'remind', 'block'];
export const HISTORY_EVENTS = ['created', 'updated', 'status_changed', 'superseded', 'violation', 'escalated', 'migrated'];

/** Which status changes are allowed, and nothing else. */
export const TRANSITIONS = {
  active: ['stale', 'expired', 'superseded', 'retired'],
  stale: ['active', 'expired', 'superseded', 'retired'],
  expired: ['active', 'retired'],
  superseded: ['active', 'retired'],
  retired: ['active'],
};

export const LIMITS = {
  statement: 500,
  rationale: 1000,
  quote: 280, // a short quote of what was said, never a transcript
  author: 100,
  session: 100,
  evidence: 280,
  reason: 300,
  listItems: 20,
  violations: 20,
  history: 50,
  regex: 300,
};

export const ENFORCEMENT_DEFAULT_BLOCK_AFTER = 2;

// ---------------------------------------------------------------- helpers

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clip = (s, n) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n - 1)}…` : s);
const str = (v) => (typeof v === 'string' ? v.trim() : v);
const uniq = (a) => [...new Set(a)];

function isIsoDateTime(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(s) && !Number.isNaN(Date.parse(s));
}
function isIsoDate(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z)?$/.test(s) && !Number.isNaN(Date.parse(s));
}
function isBranchName(s) {
  return typeof s === 'string' && /^[A-Za-z0-9._/-]{1,200}$/.test(s) && !s.includes('..') && !s.startsWith('/') && !s.endsWith('/');
}

/** Runs a normaliser, collecting its error message instead of throwing. */
function attempt(errors, where, fn) {
  try { return fn(); } catch (e) { errors.push(`${where}: ${e.message}`); return undefined; }
}

// ---------------------------------------------------------------- normalisation

export function normalizeScope(scope = {}, errors = [], where = 'scope') {
  if (!isObj(scope)) { errors.push(`${where}: must be an object`); return { global: false, paths: [], commands: [], tasks: [] }; }
  const list = (key, fn) => {
    const v = scope[key] ?? [];
    if (!Array.isArray(v)) { errors.push(`${where}.${key}: must be a list`); return []; }
    if (v.length > LIMITS.listItems) errors.push(`${where}.${key}: at most ${LIMITS.listItems} items`);
    return uniq(v.map((x, i) => attempt(errors, `${where}.${key}[${i}]`, () => fn(x))).filter((x) => x !== undefined));
  };
  return {
    global: scope.global === true,
    paths: list('paths', (g) => { const n = normalizeRelativePattern(g, 'glob'); globToRegExp(n); return n; }),
    commands: list('commands', normalizeFamily),
    tasks: list('tasks', normalizeTask),
  };
}

export function normalizeUntil(until, errors = [], where = 'lifecycle.until') {
  if (until === undefined || until === null) return null;
  if (!isObj(until)) { errors.push(`${where}: must be an object or null`); return null; }
  const type = until.type;
  const value = str(until.value);
  if (!UNTIL_TYPES.includes(type)) { errors.push(`${where}.type: one of ${UNTIL_TYPES.join(', ')}`); return null; }
  if (type === 'date' && !isIsoDate(value)) errors.push(`${where}.value: a date like 2026-12-20`);
  if ((type === 'branch_merged' || type === 'tag_exists') && !isBranchName(value)) errors.push(`${where}.value: a ${type === 'tag_exists' ? 'tag like v1.4.0' : 'branch name like feature/redesign'}`);
  if (type.startsWith('file_')) {
    const v = attempt(errors, `${where}.value`, () => normalizeRelativePattern(value, 'path'));
    if (type === 'file_contains' || type === 'file_lacks') {
      const pattern = typeof until.pattern === 'string' ? until.pattern : '';
      if (!pattern || pattern.length > 200) errors.push(`${where}.pattern: the literal text to look for (1-200 characters)`);
      return { type, value: v ?? value, pattern };
    }
    if (until.pattern !== undefined) errors.push(`${where}.pattern: only for file_contains / file_lacks`);
    return { type, value: v ?? value };
  }
  if (until.pattern !== undefined) errors.push(`${where}.pattern: only for file_contains / file_lacks`);
  return { type, value };
}

export function normalizeAnchors(anchors = [], errors = [], where = 'anchors') {
  if (!Array.isArray(anchors)) { errors.push(`${where}: must be a list`); return []; }
  if (anchors.length > LIMITS.listItems) errors.push(`${where}: at most ${LIMITS.listItems} items`);
  const out = [];
  anchors.forEach((a, i) => {
    const w = `${where}[${i}]`;
    if (!isObj(a) || !ANCHOR_TYPES.includes(a.type)) { errors.push(`${w}.type: one of ${ANCHOR_TYPES.join(', ')}`); return; }
    const value = str(a.value);
    if (typeof value !== 'string' || !value) { errors.push(`${w}.value: required`); return; }
    if (a.type === 'path') {
      const v = attempt(errors, `${w}.value`, () => normalizeRelativePattern(value, 'path'));
      if (v) out.push({ type: 'path', value: v });
    } else if (a.type === 'symbol') {
      if (!/^[A-Za-z_$][\w$.:#-]{0,120}$/.test(value)) { errors.push(`${w}.value: a code identifier`); return; }
      const anchor = { type: 'symbol', value };
      if (a.in !== undefined && a.in !== null) {
        const inPath = attempt(errors, `${w}.in`, () => normalizeRelativePattern(a.in, 'path'));
        if (inPath) anchor.in = inPath;
      }
      out.push(anchor);
    } else if (a.type === 'npm_script') {
      if (!/^[\w:.@/-]{1,100}$/.test(value)) { errors.push(`${w}.value: an npm script name`); return; }
      out.push({ type: 'npm_script', value });
    } else if (a.type === 'text') {
      if (value.length > 200) { errors.push(`${w}.value: at most 200 characters`); return; }
      const inPath = a.in !== undefined && a.in !== null ? attempt(errors, `${w}.in`, () => normalizeRelativePattern(a.in, 'path')) : undefined;
      if (!inPath) { errors.push(`${w}.in: the file that must contain this text`); return; }
      out.push({ type: 'text', value, in: inPath });
    } else if (a.type === 'command') {
      const v = attempt(errors, `${w}.value`, () => normalizeFamily(value));
      if (v) out.push({ type: 'command', value: v });
    }
  });
  return out;
}

export function normalizeEnforcement(enf, errors = [], where = 'enforcement') {
  const base = { level: 'inform', match: null, block_after: ENFORCEMENT_DEFAULT_BLOCK_AFTER, violations: [] };
  if (enf === undefined || enf === null) return base;
  if (!isObj(enf)) { errors.push(`${where}: must be an object`); return base; }
  const level = enf.level ?? 'inform';
  if (!ENFORCEMENT_LEVELS.includes(level)) errors.push(`${where}.level: one of ${ENFORCEMENT_LEVELS.join(', ')}`);
  const blockAfter = enf.block_after ?? ENFORCEMENT_DEFAULT_BLOCK_AFTER;
  if (!Number.isInteger(blockAfter) || blockAfter < 1 || blockAfter > 10) errors.push(`${where}.block_after: a whole number from 1 to 10`);

  let match = null;
  if (enf.match !== undefined && enf.match !== null) {
    const m = enf.match;
    if (!isObj(m)) errors.push(`${where}.match: must be an object or null`);
    else {
      if (typeof m.tool !== 'string' || !/^[A-Za-z_*]+(\|[A-Za-z_*]+)*$/.test(m.tool)) errors.push(`${where}.match.tool: tool names like "Edit|Write" or "Bash"`);
      const hasGlob = m.path_glob !== undefined && m.path_glob !== null;
      const hasRegex = m.command_regex !== undefined && m.command_regex !== null;
      if (hasGlob === hasRegex) errors.push(`${where}.match: set exactly one of path_glob or command_regex`);
      match = { tool: m.tool };
      if (hasGlob) {
        const g = attempt(errors, `${where}.match.path_glob`, () => { const n = normalizeRelativePattern(m.path_glob, 'glob'); globToRegExp(n); return n; });
        if (g) match.path_glob = g;
      }
      if (hasRegex) {
        if (typeof m.command_regex !== 'string' || m.command_regex.length > LIMITS.regex) errors.push(`${where}.match.command_regex: a string of at most ${LIMITS.regex} characters`);
        else attempt(errors, `${where}.match.command_regex`, () => { new RegExp(m.command_regex); match.command_regex = m.command_regex; });
      }
    }
  }
  if (level === 'block' && !match) errors.push(`${where}: level "block" needs a match, so the hook knows exactly what to block`);

  const violations = Array.isArray(enf.violations) ? enf.violations.slice(-LIMITS.violations) : [];
  return { level, match, block_after: blockAfter, violations };
}

/**
 * Builds a complete, valid memory from what Claude provides. Returns { memory, errors }.
 * `now`, `id` and `session` come from the store.
 */
export function buildMemory(input, { id, now, session = null } = {}) {
  const errors = [];
  if (!isObj(input)) return { memory: null, errors: ['memory: must be an object'] };
  const at = (now ?? new Date()).toISOString();

  const kind = input.kind ?? 'decision';
  if (!KINDS.includes(kind)) errors.push(`kind: one of ${KINDS.join(', ')}`);

  const visibility = input.visibility ?? 'shared';
  if (!VISIBILITIES.includes(visibility)) errors.push(`visibility: one of ${VISIBILITIES.join(', ')}`);

  const statement = str(input.statement);
  if (typeof statement !== 'string' || !statement) errors.push('statement: required, one imperative sentence');
  else if (statement.length > LIMITS.statement) errors.push(`statement: at most ${LIMITS.statement} characters`);

  const rationale = str(input.rationale) || null;
  if (rationale !== null && (typeof rationale !== 'string' || rationale.length > LIMITS.rationale)) errors.push(`rationale: text of at most ${LIMITS.rationale} characters`);

  const src = isObj(input.source) ? input.source : {};
  const who = src.who ?? 'user';
  if (!WHO.includes(who)) errors.push(`source.who: one of ${WHO.join(', ')}`);
  const source = {
    who,
    author: clip(str(src.author) || null, LIMITS.author),
    when: isIsoDateTime(src.when) ? src.when : at,
    session: clip(str(src.session) || session || null, LIMITS.session),
    quote: clip(str(src.quote) || null, LIMITS.quote),
  };

  const scope = normalizeScope(input.scope, errors);
  if (!scope.global && !scope.paths.length && !scope.commands.length && !scope.tasks.length) {
    errors.push('scope: set global: true, or at least one path, command or task, so Mnemos knows where it applies');
  }

  const memory = {
    schema_version: SCHEMA_VERSION,
    id,
    kind,
    visibility,
    statement,
    rationale,
    source,
    scope,
    lifecycle: {
      status: 'active',
      status_reason: null,
      until: normalizeUntil(input.until ?? input.lifecycle?.until, errors),
      supersedes: [],
      superseded_by: null,
    },
    anchors: normalizeAnchors(input.anchors ?? [], errors),
    enforcement: normalizeEnforcement(input.enforcement, errors),
    revision: 1,
    created_at: at,
    updated_at: at,
    history: [{ rev: 1, at, event: 'created', reason: null }],
  };
  return { memory, errors };
}

/** Full check of a stored memory (after reading, before writing). Returns a list of problems. */
export function validateMemory(m) {
  const errors = [];
  if (!isObj(m)) return ['memory: must be an object'];
  if (m.schema_version !== SCHEMA_VERSION) errors.push(`schema_version: expected ${SCHEMA_VERSION}`);
  if (!isValidId(m.id)) errors.push('id: must look like mn_20261213_4fa91c');
  if (!KINDS.includes(m.kind)) errors.push(`kind: one of ${KINDS.join(', ')}`);
  if (!VISIBILITIES.includes(m.visibility)) errors.push(`visibility: one of ${VISIBILITIES.join(', ')}`);
  if (typeof m.statement !== 'string' || !m.statement || m.statement.length > LIMITS.statement) errors.push('statement: required text');
  if (m.rationale !== null && typeof m.rationale !== 'string') errors.push('rationale: text or null');
  if (!isObj(m.source) || !WHO.includes(m.source.who) || !isIsoDateTime(m.source.when)) errors.push('source: needs who and when');
  if (m.source?.quote && m.source.quote.length > LIMITS.quote) errors.push(`source.quote: at most ${LIMITS.quote} characters`);
  normalizeScope(m.scope, errors);
  const lc = m.lifecycle;
  if (!isObj(lc) || !STATUSES.includes(lc.status)) errors.push(`lifecycle.status: one of ${STATUSES.join(', ')}`);
  else {
    normalizeUntil(lc.until, errors);
    if (!Array.isArray(lc.supersedes) || !lc.supersedes.every(isValidId)) errors.push('lifecycle.supersedes: a list of ids');
    if (lc.superseded_by !== null && !isValidId(lc.superseded_by)) errors.push('lifecycle.superseded_by: an id or null');
    if (lc.status === 'superseded' && !lc.superseded_by) errors.push('lifecycle: a superseded memory needs superseded_by');
  }
  normalizeAnchors(m.anchors, errors);
  normalizeEnforcement(m.enforcement, errors);
  if (!Number.isInteger(m.revision) || m.revision < 1) errors.push('revision: a whole number from 1');
  if (!isIsoDateTime(m.created_at) || !isIsoDateTime(m.updated_at)) errors.push('created_at/updated_at: ISO times');
  if (!Array.isArray(m.history) || m.history.some((h) => !HISTORY_EVENTS.includes(h?.event))) errors.push('history: a list of known events');
  return errors;
}

export function canTransition(from, to) {
  return (TRANSITIONS[from] || []).includes(to);
}

/** Appends a history entry, keeping the first ("created") entry and the most recent ones. */
export function pushHistory(memory, entry) {
  const h = [...(memory.history || []), entry];
  memory.history = h.length > LIMITS.history ? [h[0], ...h.slice(h.length - LIMITS.history + 1)] : h;
}

// ---------------------------------------------------------------- migration

// MIGRATIONS[n] upgrades a memory from schema_version n to n + 1.
const MIGRATIONS = {};

/** Brings a memory read from disk up to SCHEMA_VERSION. Throws for files from a newer Mnemos. */
export function migrateMemory(raw) {
  let m = raw;
  const from = m?.schema_version;
  if (!Number.isInteger(from)) throw new Error('missing schema_version');
  if (from > SCHEMA_VERSION) throw new Error(`written by a newer Mnemos (schema ${from}); this one reads up to ${SCHEMA_VERSION}`);
  // Added within schema 1, before any release: files without it are shared.
  if (m.visibility === undefined) m = { ...m, visibility: 'shared' };
  for (let v = from; v < SCHEMA_VERSION; v++) {
    if (!MIGRATIONS[v]) throw new Error(`no migration from schema ${v}`);
    m = MIGRATIONS[v](m);
    m.schema_version = v + 1;
  }
  return { memory: m, migrated: from !== SCHEMA_VERSION };
}
