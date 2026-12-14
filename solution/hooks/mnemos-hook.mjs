#!/usr/bin/env node
// Mnemos hook entry. Claude Code runs this for every registered event (hooks/hooks.json) with the
// event as JSON on stdin; the answer goes to stdout as JSON. One script, dispatching on
// hook_event_name, so every hook resolves the project and the store exactly like the MCP server.
//
// Two halves, both "hooks observe":
//   deliver (jobs 3, 6): bring memories back where they apply, stop or block broken rules
//                        -> only in a project that has .mnemos/
//   lifecycle (job 2):   at session start and after actions that can change files, scripts,
//                        branches or tags: expire memories whose end condition is met, flag those
//                        whose dependencies are gone as stale (no longer applied), restore them
//                        when the dependency is back
//   capture (jobs 1, 4): notice decision/correction cues and failures that later succeeded, and
//                        ask Claude once (Stop) to decide what to keep -> also before .mnemos/
//                        exists, with session state in the plugin's data folder
//   instructions (job 5): at session start (before Claude Code loads CLAUDE.md) and after state
//                        changes, rewrite CLAUDE.md's Mnemos section and .claude/rules/mnemos/
//                        from the memories; InstructionsLoaded records what those files delivered,
//                        so hooks don't repeat it; hand edits and outdated hand-written lines
//                        become questions for Claude
//   review reminder:     at a fresh session start, when 5+ things wait for /mnemos:review, one line
//                        to the person (systemMessage), at most once a week on this machine
//
// Rules this script keeps:
//   - It never fails the session: any error ends in exit 0 with no output (logged to state/).
//   - It never creates .mnemos/: only a `remember` the person approved does.
//   - It never answers "allow": Mnemos doesn't grant permissions. It adds context, denies or asks.
//   - It writes ids, counts, cue words, command families and short redacted evidence; never
//     prompts, file contents or command output.
//   - No network, no dependencies.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from '../lib/store.mjs';
import { openJournal, pruneJournals, fallbackStateDir } from '../lib/journal.mjs';
import { redactString } from '../lib/redact.mjs';
import {
  forSessionStart, forPrompt, forToolUse, forToolResult, forMemoryTool, breakNote, MCP_TOOL_PREFIX, SHELL_TOOLS,
} from '../lib/deliver.mjs';
import {
  onPrompt, onShellFailure, onShellSuccess, onMemoryToolUsed, onStop, resolvedNote, addStale, lifecycleNote,
  addHandEdited, addStaleInstruction, addOverBudget,
} from '../lib/capture.mjs';
import { runLifecycle, mayChangeFacts, touchesGit, projectProbe } from '../lib/lifecycle.mjs';
import { commandFamilies } from '../lib/scope.mjs';
import { renderInstructions, readRendered, nativeIds, managedEditHit, MAX_CLAUDE_MD_RULES } from '../lib/render.mjs';
import { staleInstructions, fingerprint } from '../lib/instructions.mjs';
import { toProjectRelative, isCaseInsensitive } from '../lib/paths.mjs';
import { reviewReminder, markReviewed, isKept, handEditedKey, overBudgetKey } from '../lib/review.mjs';

const MAX_LOG_BYTES = 64 * 1024;

/** Handles one event. Returns the JSON object to print, or null. Exported for tests. */
export function handleEvent(input, { env = process.env, platform = process.platform, now = () => new Date(), homeDir } = {}) {
  const event = input?.hook_event_name;
  if (!event) return null;
  const cwd = input.cwd || env.CLAUDE_PROJECT_DIR || process.cwd();
  let store = null;
  try {
    store = openStore({ projectDir: env.CLAUDE_PROJECT_DIR || cwd, env, platform, now, ...(homeDir !== undefined ? { homeDir } : {}) });
  } catch { return null; } // e.g. launched inside the plugin folder: nothing to do
  const hasStore = store.hasStore();
  const stateDir = hasStore ? path.join(store.dir, 'state') : null;
  try {
    return dispatch(event, input, { store, hasStore, stateDir, cwd, platform, now, env });
  } catch (e) {
    logError(stateDir ?? fallbackStateDir(env), event, e, env);
    return null;
  }
}

function dispatch(event, input, { store, hasStore, stateDir, cwd, platform, now, env }) {
  const root = store.root;
  const active = () => (hasStore ? store.list({ status: 'active' }).memories : []);
  const journal = () => openJournal(stateDir, input.session_id, { now, env });
  const out = (hookEventName, extra) => ({ hookSpecificOutput: { hookEventName, ...extra } });
  const context = (hookEventName, parts) => {
    const text = parts.filter(Boolean).join('\n\n');
    return text ? out(hookEventName, { additionalContext: text }) : null;
  };
  const deliver = (j, ids, via) => {
    for (const id of ids) { j.markDelivered(id); store.recordDelivery(id, { via }); }
  };
  const toolName = String(input.tool_name || '');
  const toolInput = input.tool_input || {};
  // Job 5: bring CLAUDE.md's Mnemos section and .claude/rules/mnemos/ in line with the memories.
  // A file someone edited by hand is kept and becomes a question for Claude.
  const render = (j) => {
    let r;
    try { r = renderInstructions(store); } catch (e) { logError(stateDir, `${event}/render`, e, env); return null; }
    // What the person chose to keep as is (in a review) is not asked about again.
    for (const e of r.handEdited) if (!isKept(store, handEditedKey(store, e.file))) addHandEdited(j, e, now);
    if (r.overflow.length && !isKept(store, overBudgetKey(r.overflow))) addOverBudget(j, { count: r.plan.claudeMd.length + r.overflow.length, max: MAX_CLAUDE_MD_RULES, ids: r.overflow.map((m) => m.id) }, now);
    return r;
  };
  const native = () => nativeIds(readRendered(root));

  switch (event) {
    case 'SessionStart': {
      // Old session notes go, including those written before a project had a store.
      pruneJournals(fallbackStateDir(env), { now });
      if (!hasStore) return null;
      const j = journal();
      // Job 2 first, so nothing outdated is delivered or written below.
      const changes = runLifecycle(store, { now });
      for (const { memory, missing } of changes.stale) addStale(j, memory, missing, now);
      // Job 5: rewrite the instruction files now; Claude Code loads CLAUDE.md after this hook.
      render(j);
      for (const s of newStaleInstructions(root, stateDir, now)) addStaleInstruction(j, s, now);
      const res = forSessionStart(active(), j, { source: input.source, inClaudeMd: native().claudeMd });
      deliver(j, res.delivered, 'session_start');
      deliver(j, res.native, 'claude_md');
      j.save();
      pruneJournals(stateDir, { now });
      const ctx = context('SessionStart', [lifecycleNote(changes), res.context]);
      // The weekly /mnemos:review reminder goes to the person, not to Claude: one line, at most
      // once a week, only on a fresh start (not after /clear, resume or compaction).
      let reminder = null;
      if (!input.source || input.source === 'startup') {
        try { reminder = reviewReminder(store, { now }); } catch (e) { logError(stateDir, 'SessionStart/review', e, env); }
      }
      return reminder ? { ...(ctx ?? {}), systemMessage: reminder } : ctx;
    }

    case 'InstructionsLoaded': {
      // Claude Code loaded an instruction file: memories it carries have reached Claude.
      if (!hasStore || !input.file_path) return null;
      const relPath = toProjectRelative(input.file_path, root, platform);
      if (!relPath) return null;
      const same = (a, b) => (isCaseInsensitive(platform) ? a.toLowerCase() === b.toLowerCase() : a === b);
      const rendered = readRendered(root);
      const rule = rendered.rules.find((r) => same(r.file, relPath) && !r.handEdited);
      const cm = rendered.claudeMd && same(rendered.claudeMd.file, relPath) && !rendered.claudeMd.handEdited ? rendered.claudeMd : null;
      const ids = rule?.ids ?? cm?.ids ?? [];
      if (!ids.length) return null;
      const j = journal();
      const fresh = ids.filter((id) => !j.wasDelivered(id));
      deliver(j, fresh, rule ? 'rules_file' : 'claude_md');
      if (fresh.length) j.save();
      return null;
    }

    case 'UserPromptSubmit': {
      const j = journal();
      const res = hasStore ? forPrompt(active(), j, { prompt: input.prompt, root, cwd, platform, inRules: native().rules }) : { context: null, delivered: [] };
      deliver(j, res.delivered, 'prompt');
      const nudge = onPrompt(j, input.prompt, { now });
      if (res.delivered.length || nudge) j.save();
      return context('UserPromptSubmit', [res.context, nudge]);
    }

    case 'PreToolUse': {
      if (!hasStore) return null;
      if (toolName.startsWith(MCP_TOOL_PREFIX)) {
        const res = forMemoryTool(toolName, toolInput, (id) => store.get(id));
        return res.decision ? out('PreToolUse', { permissionDecision: 'ask', permissionDecisionReason: res.reason }) : null;
      }
      const j = journal();
      const res = forToolUse(active(), j, {
        toolName, toolInput, root, cwd, platform,
        inRules: native().rules,
        managedHit: (action) => managedEditHit(root, toolName, toolInput, [...action.editPaths, ...action.writePaths]),
      });
      if (res.decision === 'deny') {
        if (res.stopped) j.markStopped(res.stopped.id, res.stopped.key);
        if (res.delivered) deliver(j, res.delivered, 'tool_use_pause');
        if (res.stopped || res.delivered) j.save();
        return out('PreToolUse', { permissionDecision: 'deny', permissionDecisionReason: res.reason });
      }
      if (!res.context) return null;
      deliver(j, res.delivered, 'tool_use');
      j.save();
      return out('PreToolUse', { additionalContext: res.context });
    }

    case 'PostToolUse': {
      const notes = [];
      let memoriesChanged = false;
      // Claude used a Mnemos tool: whatever it was asked to decide is being dealt with.
      // (The MCP server rewrites the instruction files itself after every change.)
      if (toolName.startsWith(MCP_TOOL_PREFIX)) {
        const j = journal();
        const failed = Boolean(input.tool_response?.isError);
        if (onMemoryToolUsed(j, { toolName, toolInput, failed })) j.save();
        // A review ran: the weekly reminder waits another week.
        if (hasStore && !failed && toolName === `${MCP_TOOL_PREFIX}review`) markReviewed(store, now);
        return null;
      }
      // Job 6: a remind rule went through after being stopped once -> record the break.
      if (hasStore) {
        for (const { id, evidence } of forToolResult(active(), { toolName, toolInput, root, cwd, platform })) {
          const { memory, escalated } = store.recordViolation(id, { evidence, session: input.session_id ?? null });
          notes.push(breakNote(memory, escalated));
          if (escalated) memoriesChanged = true; // its line now says Mnemos blocks it
        }
      }
      // Job 2: did this action remove or change something memories depend on?
      const families = typeof toolInput.command === 'string' ? commandFamilies(toolInput.command) : [];
      const edited = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(toolName);
      if (hasStore && (edited || mayChangeFacts(families))) {
        const changes = runLifecycle(store, { now, git: touchesGit(families), symbols: false });
        if (changes.expired.length || changes.stale.length || changes.restored.length) {
          const j = journal();
          for (const { memory, missing } of changes.stale) addStale(j, memory, missing, now);
          j.save();
          notes.push(lifecycleNote({ ...changes, waiting: [] }));
          memoriesChanged = true;
        }
      }
      // Job 5: what changed above changes what the instruction files must say.
      if (hasStore && memoriesChanged) {
        const j = journal();
        const before = j.data.pending.length;
        render(j);
        if (j.data.pending.length !== before) j.save();
      }
      // Job 4: a command that failed earlier in the session now succeeded.
      if (SHELL_TOOLS.includes(toolName) && typeof toolInput.command === 'string') {
        const j = journal();
        const before = JSON.stringify(j.data.failures);
        const resolved = onShellSuccess(j, { command: toolInput.command, now });
        if (resolved) notes.push(resolvedNote(resolved));
        if (resolved || JSON.stringify(j.data.failures) !== before) j.save();
      }
      return context('PostToolUse', notes);
    }

    case 'PostToolUseFailure': {
      if (!SHELL_TOOLS.includes(toolName) || typeof toolInput.command !== 'string') return null;
      const j = journal();
      if (onShellFailure(j, { command: toolInput.command, error: input.error, isInterrupt: input.is_interrupt, now })) j.save();
      return null; // observe only: whether it matters is decided once it is resolved
    }

    case 'Stop': {
      const j = journal();
      const reason = onStop(j);
      if (!reason) return null;
      j.save();
      return { decision: 'block', reason };
    }

    default:
      return null;
  }
}

/**
 * Hand-written instructions that point at something gone, not raised on this machine before:
 * each outdated line is a question for Claude once, not every session. At most 3 at a time.
 */
function newStaleInstructions(root, stateDir, now) {
  const file = path.join(stateDir, 'instructions.json');
  let seen = {};
  try { seen = JSON.parse(fs.readFileSync(file, 'utf8')).raised ?? {}; } catch { /* first time */ }
  const fresh = staleInstructions(root, { probe: projectProbe(root) }).filter((s) => !seen[fingerprint(s)]).slice(0, 3);
  if (!fresh.length) return [];
  for (const s of fresh) seen[fingerprint(s)] = now().toISOString();
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, raised: seen }, null, 2)}\n`);
  return fresh;
}

function logError(stateDir, event, e, env) {
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const file = path.join(stateDir, 'hook-errors.log');
    try { if (fs.statSync(file).size > MAX_LOG_BYTES) fs.unlinkSync(file); } catch { /* none yet */ }
    const msg = redactString(String(e?.message || e), { env }).text.slice(0, 300).replace(/\s+/g, ' ');
    fs.appendFileSync(file, `${new Date().toISOString()} ${event}: ${msg}\n`);
  } catch { /* never fail the session over a log line */ }
}

// ---------------------------------------------------------------- run as a hook

async function main() {
  let raw = '';
  try {
    for await (const chunk of process.stdin) raw += chunk;
    const input = JSON.parse(raw.replace(/^﻿/, ''));
    const result = handleEvent(input);
    if (result) process.stdout.write(JSON.stringify(result));
  } catch { /* bad input or an unexpected failure: say nothing, never break the session */ }
  process.exitCode = 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
