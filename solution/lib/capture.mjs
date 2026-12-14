// Jobs 1 and 4, the observing half: notice what *might* be worth remembering and ask Claude once.
// Hooks observe facts (cue words in a message, a command that failed and later succeeded); Claude
// decides whether it is a lasting decision or a lesson and records it with `remember`.
//
// Nothing here stores a prompt or command output: a pending item keeps the cue words that fired,
// command families and exit codes.

import { commandSegments, commandFamily } from './scope.mjs';
import { actionKey } from './journal.mjs';
import { redactString } from './redact.mjs';
import { MCP_TOOL_PREFIX } from './deliver.mjs';

// ---------------------------------------------------------------- cues in the person's message

// Phrases that usually set something lasting. Each is matched as words, case-insensitively.
const DECISION_CUES = [
  'from now on', 'going forward', 'from here on', 'always', 'never', "don't ever", 'do not ever',
  'make sure to always', 'we decided', "we've decided", 'the rule is', 'as a rule', 'remember that',
  'remember to', 'please remember', 'keep in mind', "let's use", "let's go with", "let's always", 'we use',
  'we only use', 'by default',
];
// Phrases that usually correct Claude or an earlier rule.
const CORRECTION_CUES = [
  'i told you', "that's wrong", 'that is wrong', 'not like that', 'stop doing', "don't do that",
  'you did it again', 'again?', 'why did you', 'i said', 'we stopped using', 'is deprecated', 'no longer use',
  "we don't use", 'we do not use', 'instead of',
];
// "always"/"never"/"by default" inside a question are rarely decisions ("why does it always fail?").
const WEAK_IN_QUESTIONS = new Set(['always', 'never', 'by default', 'we use', 'instead of']);

const cueRe = (cue) => new RegExp(`(?:^|[^a-z0-9'])${cue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/'/g, "['’]")}(?![a-z0-9])`, 'i');
const DECISION_RES = DECISION_CUES.map((c) => [c, cueRe(c)]);
const CORRECTION_RES = CORRECTION_CUES.map((c) => [c, cueRe(c)]);

/** Prose only: drop fenced code, inline code and quoted strings, where cue words mean nothing. */
function prose(text) {
  return String(text || '').replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ').replace(/"[^"\n]{0,200}"/g, ' ');
}

/**
 * Cue words in a message: { decision: [...], correction: [...] }. Slash commands are ignored.
 * Sentences that are questions don't count for weak cues ("always", "never").
 */
export function detectCues(prompt) {
  const text = String(prompt || '').trim();
  const out = { decision: [], correction: [] };
  if (!text || text.startsWith('/')) return out;
  const sentences = prose(text).split(/(?<=[.!?\n])\s+/);
  for (const s of sentences) {
    const isQuestion = /\?\s*$/.test(s.trim());
    for (const [c, re] of DECISION_RES) if (re.test(s) && !(isQuestion && WEAK_IN_QUESTIONS.has(c))) out.decision.push(c);
    for (const [c, re] of CORRECTION_RES) if (re.test(s) && !(isQuestion && WEAK_IN_QUESTIONS.has(c))) out.correction.push(c);
  }
  out.decision = [...new Set(out.decision)].slice(0, 5);
  out.correction = [...new Set(out.correction)].slice(0, 5);
  return out;
}

// ---------------------------------------------------------------- failures and their resolution

// Commands that only set the stage or look around; they never fail "for real", fix anything,
// or say anything useful as a step in between.
const STAGING = new Set(['cd', 'pushd', 'popd', 'set-location', 'echo', 'export', 'set', 'source', 'true', 'false', 'clear', 'sleep', 'printf']);
const LOOKING = new Set(['ls', 'dir', 'file', 'stat', 'cat', 'type', 'head', 'tail', 'grep', 'rg', 'sort', 'uniq', 'wc', 'less', 'more', 'find', 'which', 'where', 'pwd', 'tree', 'get-content', 'get-childitem', 'select-object', 'select-string', 'tee', 'jq']);
const firstWord = (f) => f.split(' ')[0];

/** Each command of a shell line with its family and normalised text, without cd/echo/ls/cat/head... */
function steps(command) {
  let where = ''; // a cd earlier in the line is part of "the same command": same folder, same arguments
  const out = [];
  for (const seg of commandSegments(command)) {
    const family = commandFamily(seg);
    const text = seg.trim().replace(/\s+/g, ' ');
    if (/^(cd|pushd|set-location)$/.test(firstWord(family || ''))) { where = `${where}${text}; `; continue; }
    if (!family || STAGING.has(firstWord(family)) || LOOKING.has(firstWord(family))) continue;
    out.push({ family, text: `${where}${text}` });
  }
  return out;
}

/** The family that matters in a shell line: the last real command (not cd/echo, not a pipe filter). */
export function mainFamily(command) {
  const st = steps(command);
  if (st.length) return st[st.length - 1].family;
  const fams = commandSegments(command).map(commandFamily).filter(Boolean);
  return fams[fams.length - 1] || '';
}

/**
 * The exit code of a failure ("Exit code 1\nError: ..." -> "exit code 1"), or "failed". This is all
 * Mnemos keeps of a command's output: an error message can quote a password in a form no filter
 * knows, and Claude has already seen the message itself.
 */
export function failureCode(error) {
  const m = /^\s*exit code (\d{1,5})\b/i.exec(String(error || ''));
  return m ? `exit code ${m[1]}` : 'failed';
}

const MAX_BETWEEN = 8;

/** PostToolUseFailure: opens (or refreshes) a failure record for the command family. */
export function onShellFailure(journal, { command, error, isInterrupt, now }) {
  if (isInterrupt) return null;
  const family = mainFamily(command);
  if (!family) return null;
  const step = [...steps(command)].reverse().find((s) => s.family === family);
  journal.data.failures[family] = {
    family,
    exit: failureCode(error),
    at: now().toISOString(),
    command_key: actionKey('shell', step ? step.text : String(command).trim().replace(/\s+/g, ' ')),
    between: [],
  };
  return family;
}

/**
 * PostToolUse of a shell command: if its family had failed earlier in the session, that failure is
 * possibly resolved -> a pending item for Claude, with the commands that ran in between (families
 * only). Other successful commands are noted as "in between" for every open failure.
 * Only the same family can resolve a failure: `pac pages list` never "fixes" `pac pages upload`.
 */
export function onShellSuccess(journal, { command, now }) {
  const failures = journal.data.failures;
  const note = (f, fam) => { if (fam !== f.family && !f.between.includes(fam) && f.between.length < MAX_BETWEEN) f.between.push(fam); };
  let resolved = null;
  // Walk the line in order: "pac auth create && pac pages upload" fixes and retries in one go.
  for (const step of steps(command)) {
    const open = failures[step.family];
    if (open && !resolved) {
      journal.closeFailure(step.family);
      resolved = addPending(journal, {
        type: 'failure_resolved',
        family: step.family,
        exit: open.exit,
        between: open.between,
        same_command: open.command_key === actionKey('shell', step.text),
      }, now);
      continue;
    }
    for (const f of Object.values(failures)) note(f, step.family);
  }
  return resolved;
}

// ---------------------------------------------------------------- pending items

export function addPending(journal, item, now) {
  const p = journal.data.pending;
  const id = `p${(journal.data.next_pending = (journal.data.next_pending || 0) + 1)}`;
  const full = { id, at: now().toISOString(), asked: false, handled: false, ...item };
  p.push(full);
  if (p.length > 20) p.splice(0, p.length - 20);
  return full;
}

/** UserPromptSubmit: queue cue items and return a one-line nudge for Claude (or null). */
export function onPrompt(journal, prompt, { now }) {
  const cues = detectCues(prompt);
  const notes = [];
  if (cues.correction.length) {
    addPending(journal, { type: 'correction_cue', cues: cues.correction }, now);
    notes.push(`Mnemos noticed a possible correction ("${cues.correction.join('", "')}"). If the person corrected a lasting rule or decision, record the new one with ${MCP_TOOL_PREFIX}remember (it will offer to supersede the old one); if they say a remembered rule was broken, use ${MCP_TOOL_PREFIX}report_violation.`);
  }
  if (cues.decision.length) {
    addPending(journal, { type: 'decision_cue', cues: cues.decision }, now);
    notes.push(`Mnemos noticed a possible lasting decision ("${cues.decision.join('", "')}"). If the person set something that should hold in future sessions, record it with ${MCP_TOOL_PREFIX}remember (see the mnemos:capture skill); a one-off instruction needs nothing.`);
  }
  return notes.length ? notes.join('\n') : null;
}

const WRITE_TOOLS = new Set(['remember', 'update', 'retire', 'restore', 'report_violation', 'forget']);
/** Items only asked about (once), never closed by an unrelated write. */
const ASK_ONLY = new Set(['stale_instruction', 'over_budget']);
/** Pending items a /mnemos:review also lists. */
const REVIEWED = new Set(['stale_anchor', 'stale_instruction', 'hand_edited', 'over_budget']);

/**
 * PostToolUse of a Mnemos tool: Claude dealt with what was pending. Any write closes the cue
 * items raised before it; a remember of kind lesson/known_issue also closes resolved failures.
 * Hand edits are dealt with when Claude rewrites the files with render {accept_hand_edits: true}.
 */
export function onMemoryToolUsed(journal, { toolName, toolInput = {}, failed = false }) {
  if (failed || !toolName.startsWith(MCP_TOOL_PREFIX)) return 0;
  const tool = toolName.slice(MCP_TOOL_PREFIX.length);
  if (tool === 'review') {
    // The person is reviewing: nothing gets changed without their yes, so Stop must not now ask
    // Claude to fix these (also when the review was narrowed: a full review lists them all).
    let n = 0;
    for (const it of journal.data.pending) {
      if (it.handled || it.asked || !REVIEWED.has(it.type)) continue;
      it.asked = true;
      n++;
    }
    return n;
  }
  if (tool === 'render') {
    if (toolInput.accept_hand_edits !== true) return 0;
    let n = 0;
    for (const it of journal.data.pending) if (!it.handled && it.type === 'hand_edited') { it.handled = true; n++; }
    return n;
  }
  if (!WRITE_TOOLS.has(tool)) return 0;
  const closesFailures = tool === 'remember' ? ['lesson', 'known_issue'].includes(toolInput.kind) : tool === 'update';
  let n = 0;
  for (const it of journal.data.pending) {
    if (it.handled || ASK_ONLY.has(it.type) || it.type === 'hand_edited') continue;
    if (it.type === 'failure_resolved' && !closesFailures) continue;
    // A stale memory is answered by acting on that memory (or replacing it).
    if (it.type === 'stale_anchor' && !(toolInput.id === it.memory || (toolInput.resolution?.supersedes || []).includes(it.memory) || toolInput.resolution?.merge_into === it.memory)) continue;
    it.handled = true;
    n++;
  }
  return n;
}

function describe(it, i) {
  const n = `${i + 1}.`;
  if (it.type === 'hand_edited') {
    const added = it.added ? ` It has ${it.added} line(s) that no memory says.` : '';
    const missing = it.missing?.length ? ` Memories whose line is gone or changed: ${it.missing.join(', ')} (see them with ${MCP_TOOL_PREFIX}recall).` : '';
    return `${n} Someone edited the Mnemos part of ${it.file} by hand, so Mnemos kept it as it is and stopped rewriting it.${added}${missing} Read the file, decide what each edit means and record it: a new rule -> ${MCP_TOOL_PREFIX}remember (who "user", their wording, no rationale they didn't give); a changed rule -> update or remember with supersedes; a removed rule -> don't retire it yourself: ask the person whether that memory should end (it stays in force until they say so). Then call ${MCP_TOOL_PREFIX}render with {"accept_hand_edits": true} to rewrite the file from the memories, and tell the person in one line what you recorded.`;
  }
  if (it.type === 'stale_instruction') {
    return `${n} A hand-written instruction in ${it.file} (line ${it.line}) names a file or script that is gone. Mnemos never edits the person's own instructions. Read that line, check what replaced it, then tell the person in your final message and propose the fix (for example: the corrected rule saved with ${MCP_TOOL_PREFIX}remember, so Mnemos keeps it up to date from then on, and the old line removed). Change their file only if they agree.`;
  }
  if (it.type === 'over_budget') {
    return `${n} ${it.count} project-wide memories don't fit the ${it.max}-line Mnemos section of CLAUDE.md, so ${it.ids.length} of them (${it.ids.join(', ')}) only arrive through hooks. Project-wide should mean "true for any work in this project": if some are really about certain folders, commands or kinds of work, narrow their scope with ${MCP_TOOL_PREFIX}update (they move to .claude/rules/mnemos/ or the hooks). If they all really are project-wide, leave them and mention it to the person.`;
  }
  if (it.type === 'stale_anchor') {
    return `${n} Memory ${it.memory} ("${it.statement}") depends on something that is gone: ${it.missing.join('; ')}. Mnemos stopped applying it. Look at what replaced it, then: ${MCP_TOOL_PREFIX}update it (new file, script or key; fix its anchors or scope), or ${MCP_TOOL_PREFIX}restore it if it is still true (remove the missing anchor with update first). If you think it no longer holds, don't retire it yourself: tell the person and propose retiring it; it stays stale (not applied) until they decide. If it is a rule the person set, tell them what you changed.`;
  }
  if (it.type === 'decision_cue') {
    return `${n} The person's message had decision words ("${it.cues.join('", "')}"). If it set something lasting (a choice, an always/never rule, a convention), record it with ${MCP_TOOL_PREFIX}remember: who "user", the reason only if they gave one (otherwise leave it out and ask them why), the narrowest true scope, "until" if it ends. If it was a one-off instruction, nothing to keep.`;
  }
  if (it.type === 'correction_cue') {
    return `${n} The person's message looked like a correction ("${it.cues.join('", "')}"). If it replaces a remembered rule, call ${MCP_TOOL_PREFIX}remember with the new rule and supersede the old one; if they said a remembered rule was broken, call ${MCP_TOOL_PREFIX}report_violation. If it only corrected this task, nothing to keep.`;
  }
  const between = it.between?.length ? ` after running: ${it.between.join(', ')}` : '';
  const how = it.same_command ? 'The same command later succeeded' : 'It later succeeded with different arguments';
  return `${n} \`${it.family}\` failed (${it.exit ?? 'failed'}). ${how}${between}. If you know what actually fixed it and it will happen again, record a lesson with ${MCP_TOOL_PREFIX}remember: kind "lesson", who "observed", scope.commands ["${it.family}"], the fix in the statement (only the step that fixed it, not checks in between). Typos, network blips or a tool missing on this machine are not lessons.`;
}

/**
 * Stop: if anything is pending and has not been asked about, hold the turn open once with a list.
 * Every item is asked about at most once, so this can't loop (Claude Code also stops after 8).
 */
export function onStop(journal) {
  const ask = journal.data.pending.filter((it) => !it.handled && !it.asked);
  if (!ask.length) return null;
  for (const it of ask) it.asked = true;
  return [
    'Mnemos — before finishing, decide on what it noticed in this turn (each is asked once; then it is dropped):',
    ...ask.map(describe),
    'Act on the ones worth keeping, then finish with one short line saying what you recorded (or that nothing needed keeping), plus anything an item says to tell the person. Do not ask the person unless you genuinely cannot tell.',
  ].join('\n');
}

/** The Mnemos part of a file was edited by hand: ask Claude (once per file and session). */
export function addHandEdited(journal, h, now) {
  if (journal.data.pending.some((p) => p.type === 'hand_edited' && p.file === h.file && !p.handled)) return null;
  // Counts and ids only: the lines themselves stay in the person's file.
  return addPending(journal, { type: 'hand_edited', file: h.file, added: (h.added || []).length, missing: (h.missing || []).slice(0, 5).map((m) => m.id) }, now);
}

/** A hand-written instruction names something that is gone. */
export function addStaleInstruction(journal, s, now) {
  if (journal.data.pending.some((p) => p.type === 'stale_instruction' && p.file === s.file && p.line === s.line)) return null;
  return addPending(journal, { type: 'stale_instruction', file: s.file, line: s.line }, now);
}

/** Too many project-wide memories for the CLAUDE.md section. */
export function addOverBudget(journal, { count, max, ids }, now) {
  if (journal.data.pending.some((p) => p.type === 'over_budget')) return null;
  return addPending(journal, { type: 'over_budget', count, max, ids: ids.slice(0, 10) }, now);
}

/** Queues a stale memory for Claude to review (once). */
export function addStale(journal, memory, missing, now) {
  if (journal.data.pending.some((p) => p.type === 'stale_anchor' && p.memory === memory.id && !p.handled)) return null;
  // Filter first, then shorten: a cut secret would no longer be recognised.
  return addPending(journal, { type: 'stale_anchor', memory: memory.id, statement: redactString(memory.statement).text.slice(0, 160), missing: missing.slice(0, 3) }, now);
}

/** What changed in the project's memory, as a short note for Claude. */
export function lifecycleNote({ expired, stale, restored, waiting }, { header = true } = {}) {
  const lines = [];
  for (const { memory, fact } of expired) lines.push(`- Expired: ${memory.id} "${memory.statement}" (its end condition is met: ${fact}). It no longer applies.`);
  for (const { memory, missing } of stale) lines.push(`- No longer applied until reviewed: ${memory.id} "${memory.statement}" (${missing.join('; ')}).`);
  for (const { memory } of restored) lines.push(`- Applies again: ${memory.id} "${memory.statement}" (what it depends on exists again).`);
  if (waiting?.length) lines.push(`- Still waiting for review: ${waiting.length} stale memor${waiting.length === 1 ? 'y' : 'ies'} (${MCP_TOOL_PREFIX}recall with status ["stale"]).`);
  if (!lines.length) return null;
  return header ? ['Mnemos — changes in what the project remembers:', ...lines].join('\n') : lines.join('\n');
}

/** After PostToolUse noticed a resolved failure: a short heads-up for Claude right away. */
export function resolvedNote(it) {
  const between = it.between?.length ? ` In between: ${it.between.join(', ')}.` : '';
  return `Mnemos: \`${it.family}\` failed earlier in this session (${it.exit ?? 'failed'}) and has now succeeded${it.same_command ? '' : ' with different arguments'}.${between} When this task is done, decide whether that taught a lesson worth remembering.`;
}
