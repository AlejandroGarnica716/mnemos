// What Mnemos says or does at a given moment: which memories apply, which action to stop or block.
// Pure decisions over memories + one hook event; the hook entry (hooks/mnemos-hook.mjs) does the
// reading and writing. Hooks observe and apply what Claude stored; nothing here interprets meaning.
//
// Where each memory shows up (one rule per hook, so it appears only where its scope says):
//   SessionStart      scope.global                                  -> project-wide rules
//   UserPromptSubmit  scope.tasks, commands and paths named in the prompt
//   PreToolUse        scope.paths (edited or shell-written files), scope.commands (every command of a chain)
//                     enforcement.match -> remind: stop once / block: deny
//   PostToolUse       enforcement.match of remind rules -> a break is recorded
//
// Job 5: what CLAUDE.md's Mnemos section or a .claude/rules/mnemos/ file carries reaches Claude
// natively (lib/render.mjs), so it is not repeated here: global memories in the section are skipped
// at SessionStart, folder memories are skipped for edits and for paths named in a prompt. Shell
// writes, commands and tasks have no native trigger and stay with the hooks. Enforcement always applies.

import { pathFor, toProjectRelative, isCaseInsensitive, looksAbsolute, STORE_DIRNAME } from './paths.mjs';
import { pathMatches, commandMatches, commandSegments, commandFamilies, shellWriteTargets, taskMatches, textMentionsCommand } from './scope.mjs';
import { actionKey } from './journal.mjs';
import { MANAGED_GUARD_REASON } from './render.mjs';

export const MCP_TOOL_PREFIX = 'mcp__plugin_mnemos_memory__';
export const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
export const SHELL_TOOLS = ['Bash', 'PowerShell'];
export const MAX_PER_MESSAGE = 3;
export const MAX_SESSION_START_LINES = 15;

const KIND_ORDER = { rule: 0, lesson: 1, decision: 2, known_issue: 3 };
const LEVEL_ORDER = { block: 0, remind: 1, inform: 2 };

// ---------------------------------------------------------------- the action a tool call takes

/**
 * What a tool call touches, relative to the project root:
 *   { kind: 'edit'|'shell'|'other', tool, editPaths, writePaths, command }
 * editPaths: the file an edit tool changes. writePaths: files a shell command would change.
 * Paths outside the project are dropped: no project memory applies there.
 */
export function describeAction(toolName, toolInput = {}, { cwd, root, platform = process.platform } = {}) {
  const P = pathFor(platform);
  const rel = (p) => {
    if (!p) return null;
    const abs = looksAbsolute(p) ? p : P.resolve(cwd || root, p);
    const r = toProjectRelative(abs, root, platform);
    return r && r !== '.' ? r : null;
  };
  if (EDIT_TOOLS.includes(toolName)) {
    const p = rel(toolInput.file_path ?? toolInput.notebook_path);
    return { kind: 'edit', tool: toolName, editPaths: p ? [p] : [], writePaths: [], command: null };
  }
  if (SHELL_TOOLS.includes(toolName) && typeof toolInput.command === 'string') {
    const writePaths = shellWriteTargets(toolInput.command)
      .map((t) => rel(t.cwd && !looksAbsolute(t.path) ? P.join(t.cwd, t.path) : t.path))
      .filter(Boolean);
    return { kind: 'shell', tool: toolName, editPaths: [], writePaths: [...new Set(writePaths)], command: toolInput.command };
  }
  return { kind: 'other', tool: toolName, editPaths: [], writePaths: [], command: null };
}

/** Same action again? Edits: same file, whichever edit tool. Shell: same command text. */
function keyOf(action) {
  if (action.kind === 'edit') return actionKey('edit', ...action.editPaths);
  if (action.kind === 'shell') return actionKey('shell', action.command.trim().replace(/\s+/g, ' '));
  return actionKey(action.tool);
}

// ---------------------------------------------------------------- matching

const toolList = (spec) => String(spec || '').split('|').map((s) => s.trim()).filter(Boolean);
const toolAllowed = (spec, tool) => {
  const tools = toolList(spec);
  return tools.includes('*') || tools.includes(tool) || (SHELL_TOOLS.includes(tool) && tools.some((t) => SHELL_TOOLS.includes(t)));
};

/**
 * Does the action hit the memory's enforcement match?
 * A path rule also catches a shell command that writes to the path, whatever tools it names:
 * a blocked edit must not be made through Bash instead.
 */
export function enforcementHit(memory, action, { platform = process.platform } = {}) {
  const match = memory.enforcement?.match;
  if (!match) return null;
  if (match.path_glob) {
    const candidates = [
      ...(action.kind === 'edit' && toolAllowed(match.tool, action.tool) ? action.editPaths : []),
      ...action.writePaths,
    ];
    const hit = candidates.find((p) => pathMatches([match.path_glob], p, { platform }));
    return hit ? { what: action.kind === 'edit' ? `${action.tool} of ${hit}` : `command writing ${hit}`, path: hit } : null;
  }
  if (match.command_regex && action.kind === 'shell' && toolAllowed(match.tool, action.tool)) {
    let re;
    try { re = new RegExp(match.command_regex); } catch { return null; }
    const parts = [action.command, ...commandSegments(action.command)];
    return parts.some((p) => re.test(p)) ? { what: `command ${commandFamilies(action.command).join(', ') || 'shell'}` } : null;
  }
  return null;
}

/** Does the memory's scope cover the files or commands of the action? */
export function scopeHit(memory, action, { platform = process.platform } = {}) {
  const s = memory.scope;
  const paths = [...action.editPaths, ...action.writePaths];
  if (s.paths.length && paths.some((p) => pathMatches(s.paths, p, { platform }))) return true;
  if (s.commands.length && action.command && commandMatches(s.commands, action.command)) return true;
  return false;
}

/** Paths named in a prompt ("fix .portalconfig/manifest.yml", "in site/web-templates/"). */
export function pathsInText(text, { root, cwd, platform = process.platform } = {}) {
  const out = [];
  const P = pathFor(platform);
  for (let tok of String(text || '').match(/[^\s`'"<>()[\]{},;]+/g) || []) {
    tok = tok.replace(/[.:!?]+$/, '');
    if (!/[\\/]/.test(tok) && !/^\.?[\w-]+\.[A-Za-z0-9]{1,8}$/.test(tok)) continue; // folders or file names
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(tok)) continue; // URLs
    const rel = looksAbsolute(tok) ? toProjectRelative(tok, root, platform) : toProjectRelative(P.resolve(cwd || root, tok), root, platform);
    if (!rel || rel === '.') continue;
    out.push(rel, `${rel.replace(/\/+$/, '')}/_`); // the folder itself, and anything in it
  }
  return out;
}

// ---------------------------------------------------------------- wording

const WHO_TEXT = { user: 'the person', claude: 'Claude, with the person\'s agreement', observed: 'Mnemos, from what it observed' };
const day = (iso) => String(iso || '').slice(0, 10);
const why = (m) => (m.rationale ? ` Why: ${m.rationale}` : '');

export function contextLine(m) {
  const e = m.enforcement;
  const enf = e.level === 'block' ? ' [Mnemos blocks this]'
    : e.level === 'remind' && e.match ? ' [Mnemos stops the first attempt]' : '';
  return `- ${m.kind} ${m.id}: ${m.statement}${why(m)}${enf}`;
}

function rank(a, b) {
  return (LEVEL_ORDER[a.enforcement.level] - LEVEL_ORDER[b.enforcement.level])
    || (KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
    || b.updated_at.localeCompare(a.updated_at);
}

/** Picks memories not yet delivered this session, best first, at most `max`. */
function pickNew(memories, journal, max = MAX_PER_MESSAGE) {
  return memories.filter((m) => !journal.wasDelivered(m.id)).sort(rank).slice(0, max);
}

export function blockReason(m, hit) {
  const n = m.enforcement.violations.length;
  return [
    `Blocked by Mnemos (${hit.what}). Rule ${m.id}: "${m.statement}"${why(m)}`,
    `Set by ${WHO_TEXT[m.source.who] ?? 'the person'} on ${day(m.source.when)}${n ? `. It was broken ${n} time${n === 1 ? '' : 's'} (each time after Mnemos had stopped it once), so Mnemos now refuses every attempt` : ''}.`,
    'Do not make the same change another way (for example through a shell command). If the person wants it anyway, tell them about this rule: they can lift it, and changing a blocking rule asks them to confirm.',
  ].join(' ');
}

export function stopOnceReason(m, hit) {
  const e = m.enforcement;
  const next = e.violations.length + 1;
  return [
    `Stopped once by Mnemos (${hit.what}). Rule ${m.id}: "${m.statement}"${why(m)}`,
    `If the person explicitly asked for exactly this, tell them about the rule and repeat the same action: it will go through and count as break ${next} of ${e.block_after}${next >= e.block_after ? ', after which Mnemos blocks it' : ` (at ${e.block_after} Mnemos blocks it)`}.`,
    'Otherwise, do it another way that follows the rule.',
  ].join(' ');
}

/** Kinds that are about avoiding a repeat problem: worth holding the action back once for. */
export const PAUSE_KINDS = ['lesson', 'known_issue'];

export function pauseReason(memories, what) {
  return [
    `Paused once by Mnemos, to show what this project learned about ${what} before it runs (it will not pause for these again in this session):`,
    ...memories.map(contextLine),
    'Apply what applies here, then run it (unchanged, if nothing applies).',
  ].join('\n');
}

export const STORE_GUARD_REASON = `Mnemos: files in ${STORE_DIRNAME}/ hold the project's memories and are changed only through the Mnemos tools (${MCP_TOOL_PREFIX}remember, ${MCP_TOOL_PREFIX}update, ${MCP_TOOL_PREFIX}retire), which validate them and keep secrets out. Use those tools instead. The person can still edit these files by hand.`;

// ---------------------------------------------------------------- decisions per event

/**
 * SessionStart: project-wide rules, and a heads-up on rules that block.
 * inClaudeMd: ids the Mnemos section of CLAUDE.md carries (rendered just before Claude Code loads
 * it): those reach Claude natively, so they are counted as delivered and not repeated here.
 */
export function forSessionStart(memories, journal, { source, inClaudeMd = new Set() } = {}) {
  if (source === 'clear' || source === 'compact') journal.forgetDeliveries();
  const allGlobal = memories.filter((m) => m.scope.global).sort(rank);
  const native = allGlobal.filter((m) => inClaudeMd.has(m.id)).map((m) => m.id);
  const global = allGlobal.filter((m) => !inClaudeMd.has(m.id));
  const blocking = memories.filter((m) => !m.scope.global && m.enforcement.level === 'block');
  if (!global.length && !blocking.length) return { context: null, delivered: [], native };
  const lines = [];
  const shown = global.slice(0, MAX_SESSION_START_LINES);
  if (shown.length) lines.push(`Mnemos — project-wide rules the person and Claude agreed on in earlier sessions${native.length ? ' (besides those in CLAUDE.md)' : ''}:`, ...shown.map(contextLine));
  if (global.length > shown.length) lines.push(`- …and ${global.length - shown.length} more project-wide rules: use ${MCP_TOOL_PREFIX}recall.`);
  if (blocking.length) lines.push(`Mnemos blocks ${blocking.length} action rule${blocking.length === 1 ? '' : 's'} where they apply: ${blocking.slice(0, 5).map((m) => m.statement).join(' / ')}`);
  return { context: lines.join('\n'), delivered: shown.map((m) => m.id), native };
}

/**
 * UserPromptSubmit: memories about the kind of work, the commands or the paths the prompt names.
 * inRules: ids rendered into .claude/rules/mnemos/; Claude Code loads those when Claude reads or
 * edits a matching file, so a path named in the prompt is not a reason to repeat them here.
 */
export function forPrompt(memories, journal, { prompt, root, cwd, platform = process.platform, inRules = new Set() } = {}) {
  const paths = pathsInText(prompt, { root, cwd, platform });
  const hits = memories.filter((m) => !m.scope.global && (
    taskMatches(m.scope.tasks, prompt)
    || textMentionsCommand(m.scope.commands, prompt)
    || (!inRules.has(m.id) && m.scope.paths.length && paths.some((p) => pathMatches(m.scope.paths, p, { platform })))
  ));
  const chosen = pickNew(hits, journal);
  if (!chosen.length) return { context: null, delivered: [] };
  return {
    context: ['Mnemos — what this project remembers about this request:', ...chosen.map(contextLine)].join('\n'),
    delivered: chosen.map((m) => m.id),
  };
}

/**
 * PreToolUse. Returns one of:
 *   { decision: 'deny', reason, stopped?: {id, key} }   block, stop once, or the .mnemos/ guard
 *   { context, delivered }                               memories scoped to this file or command
 *   {}                                                   nothing to say
 * Never 'allow': Mnemos doesn't grant permissions, Claude Code's own rules still apply.
 */
export function forToolUse(memories, journal, { toolName, toolInput, root, cwd, platform = process.platform, inRules = new Set(), managedHit = () => null } = {}) {
  const action = describeAction(toolName, toolInput, { cwd, root, platform });
  if (action.kind === 'other') return {};

  const touched = [...action.editPaths, ...action.writePaths];
  const ci = isCaseInsensitive(platform);
  const inStore = (p) => { const q = ci ? p.toLowerCase() : p; return q === STORE_DIRNAME || q.startsWith(`${STORE_DIRNAME}/`); };
  if (touched.some(inStore)) return { decision: 'deny', reason: STORE_GUARD_REASON };
  // Job 5: the files Mnemos generates from memories are changed through memories.
  const managed = managedHit(action);
  if (managed) return { decision: 'deny', reason: MANAGED_GUARD_REASON(managed) };

  const key = keyOf(action);
  let goingAhead = null;
  for (const m of [...memories].sort(rank)) {
    const lvl = m.enforcement.level;
    if (lvl === 'inform') continue;
    const hit = enforcementHit(m, action, { platform });
    if (!hit) continue;
    if (lvl === 'block') return { decision: 'deny', reason: blockReason(m, hit) };
    if (!journal.wasStopped(m.id, key)) return { decision: 'deny', reason: stopOnceReason(m, hit), stopped: { id: m.id, key } };
    goingAhead ??= m; // repeated after being stopped: let it run, PostToolUse records the break
  }

  // An edit loads the matching .claude/rules/mnemos/ file natively: those memories are not repeated.
  const native = (m) => action.kind === 'edit' && inRules.has(m.id);
  const scoped = memories.filter((m) => m !== goingAhead && !native(m) && (scopeHit(m, action, { platform }) || (m.enforcement.level === 'inform' && enforcementHit(m, action, { platform }))));
  const chosen = pickNew(scoped, journal);
  // Name only the commands the memories are about, not the cd/echo around them.
  const relevant = action.command ? commandFamilies(action.command).filter((f) => chosen.some((m) => commandMatches(m.scope.commands, f))) : [];
  const what = action.kind === 'edit' ? touched[0] : (relevant.length ? relevant : commandFamilies(action.command)).join(', ') || 'this command';

  // A note arrives together with the action, so a lesson about this command would come too late
  // to prevent the failure it is about. The first time in a session, hold the action back once.
  if (!goingAhead && chosen.some((m) => PAUSE_KINDS.includes(m.kind))) {
    return { decision: 'deny', reason: pauseReason(chosen, what), delivered: chosen.map((m) => m.id) };
  }
  const lines = [];
  if (goingAhead) lines.push(`Mnemos: going ahead although rule ${goingAhead.id} forbids it ("${goingAhead.statement}"); this counts as a break.`);
  if (chosen.length) lines.push(`Mnemos — what this project remembers about ${what}:`, ...chosen.map(contextLine));
  if (!lines.length) return {};
  return { context: lines.join('\n'), delivered: chosen.map((m) => m.id) };
}

/**
 * PostToolUse: remind rules whose match the finished action hit. Each is a break the hook records
 * (the action ran after Mnemos stopped it once). Evidence names the tool and file or command
 * family only, never arguments or output.
 */
export function forToolResult(memories, { toolName, toolInput, root, cwd, platform = process.platform } = {}) {
  const action = describeAction(toolName, toolInput, { cwd, root, platform });
  if (action.kind === 'other') return [];
  const out = [];
  for (const m of memories) {
    if (m.enforcement.level !== 'remind') continue;
    const hit = enforcementHit(m, action, { platform });
    if (hit) out.push({ id: m.id, evidence: `${hit.what} after Mnemos stopped it once` });
  }
  return out;
}

/** The context Claude gets after a break was recorded. */
export function breakNote(m, escalated) {
  const e = m.enforcement;
  if (escalated) return `Mnemos recorded a break of rule ${m.id} ("${m.statement}"): broken ${e.violations.length} times, so from now on Mnemos blocks it.`;
  return `Mnemos recorded break ${e.violations.length} of ${e.block_after} of rule ${m.id} ("${m.statement}"). At ${e.block_after} Mnemos blocks it.`;
}

// ---------------------------------------------------------------- guard on Mnemos's own tools

/**
 * Before a Mnemos MCP tool runs: would it weaken a rule that blocks actions? Then Claude Code must
 * ask the person (hook answer "ask"), even if they allowed Mnemos tools. Mnemos never answers
 * "allow" for its own tools.
 */
export function forMemoryTool(toolName, toolInput = {}, getMemory) {
  if (!toolName.startsWith(MCP_TOOL_PREFIX)) return {};
  const tool = toolName.slice(MCP_TOOL_PREFIX.length);
  const blocking = (id) => { try { const m = id && getMemory(id); return m && m.enforcement.level === 'block' && m.lifecycle.status === 'active' ? m : null; } catch { return null; } };
  const ask = (m, change) => ({
    decision: 'ask',
    reason: `Mnemos: this would ${change} rule ${m.id} ("${m.statement}"), which currently blocks actions. Only the person can lift a blocking rule: confirm only if you asked for this.`,
  });
  if (tool === 'retire') { const m = blocking(toolInput.id); return m ? ask(m, 'retire') : {}; }
  if (tool === 'forget') { const m = blocking(toolInput.id); return m ? ask(m, 'delete') : {}; }
  if (tool === 'update') {
    const m = blocking(toolInput.id);
    const p = toolInput.patch || {};
    if (m && ('enforcement' in p || 'until' in p)) return ask(m, 'change the enforcement or end condition of');
    return {};
  }
  if (tool === 'remember') {
    for (const id of toolInput.resolution?.supersedes || []) { const m = blocking(id); if (m) return ask(m, 'replace'); }
  }
  return {};
}
