// The session journal: what Mnemos already told Claude in this session, which actions it stopped
// once, what it noticed and still has to ask Claude about (pending items), and commands that
// failed and haven't succeeded yet. Local state only, never committed. It holds ids, cue words,
// command families, hashed action keys, the exit code of a failed command, file names with line
// numbers, and the statement of a stale memory. No prompts, no lines from the person's files and no
// command output. Everything passes the secret filter when saved.
//
// Where it lives:
//   <project>/.mnemos/state/sessions/<session>.json   when the project has a store
//   <plugin data>/sessions/<session>.json             before it has one, so the very first decision
//                                                     can be caught without creating .mnemos/;
//                                                     moved into the store once it exists.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { redactDeep } from './redact.mjs';

const KEEP_DAYS = 14;

/** A session id as a safe file name; anything odd becomes a hash of it. */
function sessionFileName(sessionId) {
  const s = String(sessionId || 'unknown');
  if (/^[A-Za-z0-9_-]{1,100}$/.test(s)) return `${s}.json`;
  return `x-${crypto.createHash('sha256').update(s).digest('hex').slice(0, 32)}.json`;
}

/** A short, stable key for an action, so "the same action again" can be recognised without storing it. */
export function actionKey(...parts) {
  return crypto.createHash('sha256').update(parts.map((p) => String(p ?? '')).join('\u0000')).digest('hex').slice(0, 16);
}

/** Session state outside any project: the plugin's data folder, else the system temp folder. */
export function fallbackStateDir(env = process.env) {
  return env.CLAUDE_PLUGIN_DATA ? path.join(env.CLAUDE_PLUGIN_DATA, 'state') : path.join(os.tmpdir(), 'mnemos-state');
}

const fresh = () => ({ version: 1, delivered: {}, stopped: {}, pending: [], failures: {}, next_pending: 0, updated_at: null });

function readData(file) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!d || d.version !== 1) return null;
    return { ...fresh(), ...d, pending: Array.isArray(d.pending) ? d.pending : [], failures: d.failures && typeof d.failures === 'object' ? d.failures : {} };
  } catch { return null; }
}

/**
 * Hooks of one session can run at the same time (parallel tool calls). Saving re-reads the file
 * and merges, so one hook doesn't wipe what another just wrote: deliveries and stops are unions,
 * pending items are merged by id (asked/handled stick once set), failures keep the newest record.
 */
function merge(onDisk, mine) {
  if (!onDisk) return mine;
  const pending = new Map(onDisk.pending.map((p) => [p.id, p]));
  for (const p of mine.pending) {
    const o = pending.get(p.id);
    pending.set(p.id, o ? { ...o, ...p, asked: o.asked || p.asked, handled: o.handled || p.handled } : p);
  }
  const failures = { ...onDisk.failures };
  for (const [k, v] of Object.entries(mine.failures)) if (!failures[k] || failures[k].at <= v.at) failures[k] = v;
  for (const k of mine.removedFailures || []) if (failures[k] && !(mine.failures[k])) delete failures[k];
  return {
    ...mine,
    delivered: mine.forgotDeliveries ? { ...mine.delivered } : { ...onDisk.delivered, ...mine.delivered },
    stopped: { ...onDisk.stopped, ...mine.stopped },
    pending: [...pending.values()].sort((a, b) => a.at.localeCompare(b.at)).slice(-20),
    failures,
    next_pending: Math.max(onDisk.next_pending || 0, mine.next_pending || 0),
  };
}

/**
 * Opens (or starts) the journal of one session. Nothing is written until save().
 * stateDir: the store's state folder, or null if the project has no store yet.
 */
export function openJournal(stateDir, sessionId, { now = () => new Date(), env = process.env } = {}) {
  const name = sessionFileName(sessionId);
  const fallbackFile = path.join(fallbackStateDir(env), 'sessions', name);
  const file = stateDir ? path.join(stateDir, 'sessions', name) : fallbackFile;
  // A session that started before the store existed: bring what it noticed along.
  const carried = stateDir && file !== fallbackFile ? readData(fallbackFile) : null;
  let data = readData(file) ?? carried ?? fresh();
  if (carried && data !== carried) data = merge(carried, data);
  const removedFailures = new Set();
  let forgot = false;

  return {
    data,
    wasDelivered: (id) => Boolean(data.delivered[id]),
    markDelivered: (id) => { data.delivered[id] = now().toISOString(); },
    wasStopped: (memId, key) => Boolean(data.stopped[`${memId}:${key}`]),
    markStopped: (memId, key) => { data.stopped[`${memId}:${key}`] = now().toISOString(); },
    /** After /clear or compaction Claude no longer has what was delivered: deliver again. */
    forgetDeliveries: () => { data.delivered = {}; forgot = true; },
    closeFailure: (family) => { delete data.failures[family]; removedFailures.add(family); },
    save() {
      data.updated_at = now().toISOString();
      // The one gate for session state, as persist() is for memories.
      const merged = redactDeep(merge(readData(file), { ...data, removedFailures: [...removedFailures], forgotDeliveries: forgot }), { env }).value;
      // redactDeep leaves keys alone, and failures are keyed by command name: key them by the filtered one.
      merged.failures = Object.fromEntries(Object.values(merged.failures).map((f) => [f.family, f]));
      delete merged.removedFailures;
      delete merged.forgotDeliveries;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(merged)}\n`, 'utf8');
      try { fs.renameSync(tmp, file); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* gone */ } throw e; }
      if (carried) { try { fs.unlinkSync(fallbackFile); } catch { /* already moved */ } }
      Object.assign(data, merged);
    },
  };
}

/** Removes journals of sessions untouched for KEEP_DAYS days. */
export function pruneJournals(stateDir, { now = () => new Date() } = {}) {
  const dir = path.join(stateDir, 'sessions');
  let names;
  try { names = fs.readdirSync(dir); } catch { return 0; }
  const cutoff = now().getTime() - KEEP_DAYS * 86400000;
  let removed = 0;
  for (const n of names) {
    const f = path.join(dir, n);
    try { if (fs.statSync(f).mtimeMs < cutoff) { fs.unlinkSync(f); removed++; } } catch { /* raced */ }
  }
  return removed;
}
