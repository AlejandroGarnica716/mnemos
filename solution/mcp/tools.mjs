// Mnemos MCP tools: definitions (name, description with an example, input schema) and handlers.
// The handlers are thin: they check the call's shape, then hand it to the memory engine, which
// redacts, validates and enforces the lifecycle. Every answer is short text Claude can act on.
//
// Claude sees these as mcp__plugin_mnemos_memory__<name>.

import { execFileSync } from 'node:child_process';
import { findGit } from '../lib/git.mjs';
import { openStore, MnemosError } from '../lib/store.mjs';
import { projectProbe, projectGit, checkAnchors, checkUntil } from '../lib/lifecycle.mjs';
import { renderInstructions, renderNote, readRendered, readConfig, planInstructions, MAX_CLAUDE_MD_RULES, RULES_DIR } from '../lib/render.mjs';
import { relatedInstructions } from '../lib/instructions.mjs';
import { reviewFindings, formatReview, keepFindings, GROUPS } from '../lib/review.mjs';
import { buildMemory, KINDS, VISIBILITIES, WHO, STATUSES, UNTIL_TYPES, ANCHOR_TYPES, ENFORCEMENT_LEVELS } from '../lib/schema.mjs';

export const TOOL_PREFIX = 'mcp__plugin_mnemos_memory__';

// ---------------------------------------------------------------- shared schema pieces

const ID = { type: 'string', pattern: '^mn_\\d{8}_[0-9a-f]{6}$', description: 'A memory id, e.g. mn_20261213_4fa91c' };
const SCOPE = {
  type: 'object',
  description: 'Where the memory applies. Set global: true for project-wide rules, otherwise at least one of paths, commands, tasks, as narrow as is true.',
  properties: {
    global: { type: 'boolean', description: 'Applies everywhere in the project.' },
    paths: { type: 'array', items: { type: 'string' }, description: 'Globs relative to the project root, e.g. "site/web-templates/**", "*.md".' },
    commands: { type: 'array', items: { type: 'string' }, description: 'Command families: program + subcommands, no arguments, e.g. "pac pages upload".' },
    tasks: { type: 'array', items: { type: 'string' }, description: 'Keywords for kinds of work, e.g. "deploy", "release".' },
  },
  additionalProperties: false,
};
const UNTIL = {
  type: ['object', 'null'],
  description: 'When the memory stops applying, as a condition Mnemos checks at every session start and after relevant commands; when it is met the memory expires. Prefer the project change that really ends it over a date: branch_merged ("until the redesign is merged"), tag_exists ("until v1.4 is released"), file_absent ("while the old flow exists"), file_exists ("until the new config is in"), file_contains / file_lacks (a setting or dependency appears or goes). Use date only when time itself is the reason. Omit or null if it never ends.',
  properties: {
    type: { enum: UNTIL_TYPES },
    value: { type: 'string', description: 'branch_merged: a branch name; tag_exists: a tag; date: YYYY-MM-DD; file_*: a project-relative path.' },
    pattern: { type: 'string', description: 'file_contains / file_lacks only: the literal text, e.g. "\"next\": \"15" or "EnhancedDataModel: true".' },
  },
  required: ['type', 'value'],
  additionalProperties: false,
};
const ANCHORS = {
  type: 'array',
  description: 'What the memory depends on. If one disappears (file deleted, script removed, setting gone, function renamed), Mnemos stops applying the memory and asks you to update, retire or restore it. Folders in scope.paths and "npm run <script>" in scope.commands are checked too, without anchors.',
  items: {
    type: 'object',
    properties: {
      type: { enum: ANCHOR_TYPES },
      value: { type: 'string', description: 'path: project-relative path; symbol: code identifier; npm_script: script name; text: literal text such as a config key; command: command family (not checked: tools vary per machine).' },
      in: { type: 'string', description: 'symbol: the folder or file to look in; text: the file that must contain it (required).' },
    },
    required: ['type', 'value'],
    additionalProperties: false,
  },
};
const ENFORCEMENT = {
  type: 'object',
  description: 'Only for checkable prohibitions. inform = context only. remind = Mnemos stops the first matching action once and shows the rule; if it is repeated (the person asked for it), it goes through and counts as a break. block = matching actions are always denied. A remind rule with a match becomes block after block_after breaks. Changing or ending a block rule always asks the person.',
  properties: {
    level: { enum: ENFORCEMENT_LEVELS },
    match: {
      type: ['object', 'null'],
      description: 'What a hook can recognise: a tool and exactly one of path_glob or command_regex.',
      properties: {
        tool: { type: 'string', description: 'Tool names separated by |, e.g. "Edit|Write" or "Bash".' },
        path_glob: { type: 'string' },
        command_regex: { type: 'string', description: 'JavaScript regular expression tested against the Bash command.' },
      },
      required: ['tool'],
      additionalProperties: false,
    },
    block_after: { type: 'integer', minimum: 1, maximum: 10 },
  },
  additionalProperties: false,
};
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

// ---------------------------------------------------------------- definitions

export const TOOLS = [
  {
    name: 'remember',
    title: 'Remember a decision, rule or lesson',
    description: [
      'Save something the project should keep between sessions: a decision and why, a rule, a lesson from a failure, or a known issue.',
      'Use it when the person agrees or corrects something that should outlive this session. Write one rule per memory, as an imperative sentence.',
      'rationale is the reason the person gave (or that a failure showed), in their terms. If they gave none, leave rationale out: never invent or guess one. Mnemos will ask you to ask them why.',
      'Scope it as narrowly as is true. Turn time words into `until` ("until the redesign is merged" -> branch_merged). Never include secrets: values are redacted and reported back.',
      'If similar memories exist, nothing is saved and you get status "needs_decision" with candidates: call again with resolution.supersedes (the new one replaces them), resolution.merge_into (update that one instead) or resolution.force_new (they are different).',
      'Personal facts (the person\'s own account or email, personal environment URLs, paths on their machine) use visibility "local": kept on this machine, never committed. Team knowledge stays "shared" (the default).',
      'Example: {"kind":"decision","statement":"Upload the portal with `pac pages upload --modelVersion 2`.","rationale":"The site uses the enhanced data model.","scope":{"commands":["pac pages upload"],"tasks":["deploy"]},"source":{"who":"user","quote":"always upload with model version 2"}}',
      'Example (personal): {"kind":"rule","visibility":"local","statement":"Authenticate pac with the account the person named, not another one.","scope":{"commands":["pac auth"]},"source":{"who":"user"}}',
      'Example (prohibition): {"kind":"rule","statement":"Never edit files in .portalconfig/.","rationale":"pac regenerates them.","scope":{"paths":[".portalconfig/**"]},"enforcement":{"level":"remind","match":{"tool":"Edit|Write|MultiEdit","path_glob":".portalconfig/**"},"block_after":2}}',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        kind: { enum: KINDS, description: 'decision (agreed choice), rule (always/never), lesson (learned from a failure), known_issue (unresolved problem). Default: decision.' },
        visibility: { enum: VISIBILITIES, description: 'shared (default): committed with the project. local: personal facts, kept on this machine only.' },
        statement: { type: 'string', description: 'The rule in one imperative sentence (max 500 characters).' },
        rationale: { type: 'string', description: 'Why, as the person said it or a failure showed it (max 1000 characters). Omit it when nobody gave a reason; never invent one.' },
        scope: SCOPE,
        until: UNTIL,
        anchors: ANCHORS,
        enforcement: ENFORCEMENT,
        source: {
          type: 'object',
          properties: {
            who: { enum: WHO, description: 'user (the person said it), claude (you proposed it and they agreed), observed (seen in tool results).' },
            author: { type: 'string', description: 'Who said it. Default for who=user: the project\'s git user.name.' },
            quote: { type: 'string', description: 'A short quote of what was said (max 280 characters). Never a transcript.' },
          },
          additionalProperties: false,
        },
        resolution: {
          type: 'object',
          description: 'Only after a needs_decision answer. Set exactly one.',
          properties: {
            supersedes: { type: 'array', items: ID, description: 'Ids the new memory replaces.' },
            merge_into: { ...ID, description: 'Update this existing memory instead of creating a new one.' },
            force_new: { type: 'boolean', description: 'Save as a separate memory anyway.' },
          },
          additionalProperties: false,
        },
      },
      required: ['statement', 'scope'],
      additionalProperties: false,
    },
    annotations: { title: 'Remember', ...WRITES },
  },
  {
    name: 'recall',
    title: 'Recall memories',
    description: [
      'Find what the project remembers. Filter by id, free text, a file path, a command, or task words; by default only active and stale memories are returned.',
      'Use it before deciding something the project may already have settled, or to explain why a rule exists ("why did we stop doing X?": include status retired/superseded).',
      'Examples: {"command":"pac pages upload --path site"} · {"path":"site/web-templates/Header.html"} · {"text":"deploy"} · {"id":"mn_20261213_4fa91c"} · {"status":["superseded","retired"],"text":"paportal"}',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        id: ID,
        text: { type: 'string', description: 'Words to look for in statements and rationales, and task keywords.' },
        path: { type: 'string', description: 'A file path (absolute or project-relative): memories scoped to it.' },
        command: { type: 'string', description: 'A shell command: memories scoped to its command family.' },
        status: { type: 'array', items: { enum: STATUSES }, description: 'Statuses to include. Default: ["active","stale"].' },
        kind: { enum: KINDS },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Default 10.' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Recall', ...READ_ONLY },
  },
  {
    name: 'update',
    title: 'Update a memory',
    description: [
      'Change what a memory says or where it applies, e.g. after the code moved or the person refined the rule. Only the fields you pass change; scope and enforcement are merged with what is there.',
      'Pass expected_revision (from recall) to make sure nobody changed it since you read it. To end a memory use retire; to replace it with a different rule use remember with resolution.supersedes.',
      'Changing the enforcement or end condition of a rule that blocks actions always asks the person first.',
      'Example: {"id":"mn_20261213_4fa91c","patch":{"rationale":"Enhanced data model since Dec 2026.","scope":{"paths":["site/**"]}},"reason":"person clarified the scope","expected_revision":1}',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        id: ID,
        patch: {
          type: 'object',
          properties: { kind: { enum: KINDS }, visibility: { enum: VISIBILITIES }, statement: { type: 'string' }, rationale: { type: ['string', 'null'] }, scope: SCOPE, until: UNTIL, anchors: ANCHORS, enforcement: ENFORCEMENT },
          additionalProperties: false,
        },
        reason: { type: 'string', description: 'Why it changed (kept in the memory history).' },
        expected_revision: { type: 'integer', minimum: 1 },
      },
      required: ['id', 'patch', 'reason'],
      additionalProperties: false,
    },
    annotations: { title: 'Update', ...WRITES, idempotentHint: true },
  },
  {
    name: 'retire',
    title: 'Retire a memory',
    description: [
      'End a memory that no longer applies, keeping it in history (it stops being delivered). Only when the person said the rule is over or agreed to retire it; if you think a memory is outdated, propose it and wait for their yes. Retiring a rule that blocks actions always asks the person first.',
      'Example: {"id":"mn_20261213_4fa91c","reason":"the redesign was merged; checkout can be edited again"}',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: { id: ID, reason: { type: 'string', description: 'Why it ended (kept in the memory).' }, expected_revision: { type: 'integer', minimum: 1 } },
      required: ['id', 'reason'],
      additionalProperties: false,
    },
    annotations: { title: 'Retire', ...WRITES, idempotentHint: true },
  },
  {
    name: 'restore',
    title: 'Restore a memory',
    description: [
      'Make a stale, expired, superseded or retired memory active again, e.g. when a stale memory was checked and is still true.',
      'Example: {"id":"mn_20261213_4fa91c","reason":"checked: the script was only renamed back"}',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: { id: ID, reason: { type: 'string' }, expected_revision: { type: 'integer', minimum: 1 } },
      required: ['id', 'reason'],
      additionalProperties: false,
    },
    annotations: { title: 'Restore', ...WRITES, idempotentHint: true },
  },
  {
    name: 'report_violation',
    title: 'Report a broken rule',
    description: [
      'Record that a remembered rule was broken, e.g. the person says "I told you not to…" or you notice you did what a rule forbids. Describe what happened without secrets.',
      'A rule at level remind with a match becomes block once it was broken block_after times: from then on the action is denied before it runs.',
      'Example: {"id":"mn_20261213_9c01ab","evidence":"edited site/.portalconfig/manifest.yml; person: I told you not to touch .portalconfig"}',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: { id: ID, evidence: { type: 'string', description: 'What happened (max 280 characters).' } },
      required: ['id', 'evidence'],
      additionalProperties: false,
    },
    annotations: { title: 'Report violation', ...WRITES },
  },
  {
    name: 'forget',
    title: 'Forget a memory for good',
    description: [
      'Delete a memory file permanently. Only when the person explicitly asks to forget or delete it; otherwise use retire, which keeps the history.',
      'Example: {"id":"mn_20261213_4fa91c","person_confirmed":true}',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: { id: ID, person_confirmed: { type: 'boolean', description: 'true only if the person asked to delete this memory.' } },
      required: ['id', 'person_confirmed'],
      additionalProperties: false,
    },
    annotations: { title: 'Forget', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'render',
    title: 'Rewrite the instruction files',
    description: [
      `Mnemos keeps Claude's instruction files in step with the memories, after every change: active shared project-wide memories go into a managed section of CLAUDE.md (between <!-- mnemos:start --> and <!-- mnemos:end -->, at most ${MAX_CLAUDE_MD_RULES} rules), memories scoped to folders into ${RULES_DIR}/<scope>.md (loaded when matching files are read or edited). Command- or task-scoped and local memories stay with the hooks.`,
      'You rarely need this tool. If someone edited those Mnemos parts by hand, Mnemos keeps their version and does not rewrite it: turn each edit into a memory first (remember / update / retire), then call this with accept_hand_edits: true to rewrite the files from the memories. Without it, it rewrites only what nobody edited and reports the rest.',
      'Example: {"accept_hand_edits":true}',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: { accept_hand_edits: { type: 'boolean', description: 'true only after the hand edits were recorded as memories: they are then replaced by the rendering.' } },
      additionalProperties: false,
    },
    annotations: { title: 'Render', ...WRITES, idempotentHint: true },
  },
  {
    name: 'review',
    title: 'Review what Mnemos holds',
    description: [
      'Read-only. Lists what needs the person\'s attention, most urgent first: hand-edited instruction files, stale memories, possible duplicates or contradictions (between memories, and with hand-written instructions), blocking rules, rules without a reason, open known issues, memories not used on this machine, outdated hand-written lines, and project-wide rules over budget or that look narrower. Each finding comes with why it matters and the options.',
      'Use it for /mnemos:review (see that skill). It changes nothing. Act on a finding only after the person explicitly approves; never retire or forget a memory on your own.',
      'Example: {} · {"only":["stale","overlap"]}',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: { only: { type: 'array', items: { enum: GROUPS.map(([t]) => t) }, description: 'Only these kinds of finding. Default: all.' } },
      additionalProperties: false,
    },
    annotations: { title: 'Review', ...READ_ONLY },
  },
  {
    name: 'keep',
    title: 'Keep a review finding as is',
    description: [
      'Record that the person chose to leave a review finding as it is. The finding is then left out of reviews and the weekly reminder until the memory or instruction it is about changes. Nothing else changes: no memory, no file.',
      'Only when the person explicitly chose "keep as is" for that finding; never because they skipped it, said "later", or you think it is fine.',
      'keys come from the review tool. Example: {"keys":["rf_1a2b3c4d5e"],"person_confirmed":true}',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        keys: { type: 'array', items: { type: 'string', pattern: '^rf_[0-9a-f]{10}$' }, description: 'Finding keys from review.' },
        person_confirmed: { type: 'boolean', description: 'true only if the person explicitly chose to keep these as is.' },
      },
      required: ['keys', 'person_confirmed'],
      additionalProperties: false,
    },
    annotations: { title: 'Keep as is', ...WRITES, idempotentHint: true },
  },
  {
    name: 'status',
    title: 'Mnemos status',
    description: [
      'Without arguments: what Mnemos knows about this project: where memories are stored and why that folder, counts by status and kind, what is shared and what is local, rules that block actions, how memories reach Claude (CLAUDE.md section, rules files, hooks), what waits for review, and files it could not read.',
      'With path, command or task: which memories apply there, how each one reaches Claude (instruction file, hook, or enforced), and which would apply but don\'t (stale or expired). Use it to explain why a rule did or didn\'t come back somewhere.',
      'Examples: {} · {"path":"site/web-templates/Header.html"} · {"command":"pac pages upload --path site"} · {"task":"deploy the portal"}',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'A file or folder path (project-relative or absolute).' },
        command: { type: 'string', description: 'A shell command as Claude would run it.' },
        task: { type: 'string', description: 'Words describing a piece of work, as the person would ask for it.' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'Status', ...READ_ONLY },
  },
];

// ---------------------------------------------------------------- formatting

function describeScope(s) {
  if (s.global) return 'whole project';
  const parts = [];
  if (s.paths.length) parts.push(`paths ${s.paths.join(', ')}`);
  if (s.commands.length) parts.push(`commands ${s.commands.join(', ')}`);
  if (s.tasks.length) parts.push(`tasks ${s.tasks.join(', ')}`);
  return parts.join('; ');
}

/** One memory as a compact, readable block. */
export function formatMemory(m, { full = false } = {}) {
  const lines = [`${m.id} [${m.lifecycle.status}${m.visibility === 'local' ? ', local' : ''}] ${m.kind} (rev ${m.revision}): ${m.statement}`];
  lines.push(`  why: ${m.rationale || 'not given'}`);
  lines.push(`  where: ${describeScope(m.scope)}`);
  if (m.lifecycle.until) lines.push(`  until: ${m.lifecycle.until.type} ${m.lifecycle.until.value}`);
  if (m.enforcement.level !== 'inform') lines.push(`  enforcement: ${m.enforcement.level}${m.enforcement.match ? ` (${m.enforcement.violations.length}/${m.enforcement.block_after} violations)` : ''}`);
  const who = m.source.author ? `${m.source.who} (${m.source.author})` : m.source.who;
  lines.push(`  from: ${who}, ${m.source.when}${m.source.quote ? ` — "${m.source.quote}"` : ''}`);
  if (m.lifecycle.status_reason) lines.push(`  status reason: ${m.lifecycle.status_reason}`);
  if (m.lifecycle.superseded_by) lines.push(`  replaced by: ${m.lifecycle.superseded_by}`);
  if (m.lifecycle.supersedes.length) lines.push(`  replaces: ${m.lifecycle.supersedes.join(', ')}`);
  if (full && m.anchors.length) lines.push(`  anchors: ${m.anchors.map((a) => `${a.type} ${a.value}`).join(', ')}`);
  return lines.join('\n');
}

const ok = (text) => ({ content: [{ type: 'text', text }] });
const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });

const HINTS = {
  invalid: 'Fix the fields named above and call again.',
  not_found: 'Check the id with recall.',
  conflict: 'Call recall with this id to see the current version, then retry with its revision.',
  transition: 'See the allowed status changes: active -> stale/expired/superseded/retired; stale -> active/superseded/retired; expired -> active/retired; superseded/retired -> active.',
  secret: 'Remove the secret from the input; describe it instead (e.g. "the client secret from the vault").',
  corrupt: 'A memory file is damaged; ask the person to check it in .mnemos/memories/.',
  unsupported: 'This store was written by a newer Mnemos; ask the person to update the plugin.',
};

function errorResult(e, what) {
  if (e instanceof MnemosError) return fail(`${what}: ${e.message}\n${HINTS[e.code] ?? ''}`.trim());
  return fail(`${what}: unexpected error: ${e.message}`);
}

// ---------------------------------------------------------------- call checks

/** Checks a call's arguments against the tool's top-level schema: required and unknown fields. */
export function checkArgs(tool, args) {
  if (args === undefined || args === null) args = {};
  if (typeof args !== 'object' || Array.isArray(args)) return { error: 'arguments must be an object' };
  const props = tool.inputSchema.properties || {};
  const unknown = Object.keys(args).filter((k) => !(k in props));
  if (unknown.length) return { error: `unknown field(s) ${unknown.join(', ')}; allowed: ${Object.keys(props).join(', ') || 'none'}` };
  const missing = (tool.inputSchema.required || []).filter((k) => args[k] === undefined || args[k] === null || args[k] === '');
  if (missing.length) return { error: `missing required field(s): ${missing.join(', ')}` };
  return { args };
}

// ---------------------------------------------------------------- handlers

let gitNameCache = new Map();
function gitUserName(root) {
  if (gitNameCache.has(root)) return gitNameCache.get(root);
  let name = null;
  try {
    const git = findGit({ root });
    if (git) name = execFileSync(git, ['config', 'user.name'], { cwd: root, timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }).trim() || null;
  } catch { name = null; }
  gitNameCache.set(root, name);
  return name;
}

function unionBy(a, b, key) {
  const seen = new Set(a.map(key));
  return [...a, ...b.filter((x) => !seen.has(key(x)))];
}

function remember(store, args, ctx) {
  const { resolution, ...input } = args;
  if (resolution) {
    const set = ['supersedes', 'merge_into', 'force_new'].filter((k) => resolution[k] !== undefined && resolution[k] !== false);
    if (set.length !== 1) return fail('Not saved: resolution needs exactly one of supersedes, merge_into or force_new.');
  }
  if (input.source?.who === 'user' && !input.source.author && ctx.gitAuthor) {
    const author = ctx.gitAuthor(store.root);
    if (author) input.source = { ...input.source, author };
  }

  // Validate first, so a bad call gets field errors rather than overlap noise.
  const dry = buildMemory(input, { id: 'mn_00000000_000000' });
  if (dry.errors.length) return fail(`Not saved: ${dry.errors.join('; ')}\n${HINTS.invalid}`);

  if (resolution?.merge_into) {
    const target = store.get(resolution.merge_into);
    if (!target) return fail(`Not saved: no memory ${resolution.merge_into} to merge into.\n${HINTS.not_found}`);
    const scope = dry.memory.scope;
    const patch = {
      statement: dry.memory.statement,
      scope: {
        global: target.scope.global || scope.global,
        paths: [...new Set([...target.scope.paths, ...scope.paths])],
        commands: [...new Set([...target.scope.commands, ...scope.commands])],
        tasks: [...new Set([...target.scope.tasks, ...scope.tasks])],
      },
    };
    if (dry.memory.rationale) patch.rationale = dry.memory.rationale;
    if (dry.memory.anchors.length) patch.anchors = unionBy(target.anchors, dry.memory.anchors, (a) => `${a.type}:${a.value}:${a.in ?? ''}`);
    if (input.until !== undefined) patch.until = input.until;
    if (input.visibility !== undefined) patch.visibility = input.visibility;
    const m = store.update(target.id, patch, { reason: 'merged with a newer statement of the same rule' });
    return ok(`Merged into ${m.id} (now rev ${m.revision}).\n${formatMemory(m)}`);
  }

  if (resolution?.supersedes) {
    for (const oldId of resolution.supersedes) {
      const old = store.get(oldId);
      if (!old) return fail(`Not saved: no memory ${oldId} to supersede.\n${HINTS.not_found}`);
      if (!['active', 'stale'].includes(old.lifecycle.status)) return fail(`Not saved: ${oldId} is ${old.lifecycle.status}; only active or stale memories can be superseded.`);
    }
  }

  if (!resolution) {
    const overlaps = store.findOverlaps(input);
    if (overlaps.length) {
      const list = overlaps.map((o) => `- ${o.id} [${o.status}] ${o.statement} (similarity ${o.similarity}${o.shared_scope.length ? `; shared: ${o.shared_scope.join(', ')}` : ''})`).join('\n');
      return ok([
        'status: needs_decision — nothing saved yet. Similar memories exist:',
        list,
        'Decide, then call remember again with the same fields plus one of:',
        '  resolution.supersedes: [ids]  the new memory replaces them (old ones are kept as superseded)',
        '  resolution.merge_into: id     update that memory instead',
        '  resolution.force_new: true    they are different; save a separate memory',
      ].join('\n'));
    }
  }

  const { memory, redactions } = store.create(input, { session: ctx.session ?? null });
  const notes = [];
  if (resolution?.supersedes) {
    for (const oldId of resolution.supersedes) store.supersede(oldId, memory.id, { reason: `replaced by ${memory.id}` });
    notes.push(`Superseded: ${resolution.supersedes.join(', ')}.`);
  }
  if (isShared(memory) && EMAIL_RE.test(JSON.stringify([memory.statement, memory.rationale, memory.source.quote, memory.enforcement.match]))) {
    notes.push('Note: this shared memory contains an email address and will be committed with the project. If it is personal, ask the person and call update with patch {"visibility":"local"}.');
  }
  if (!memory.rationale && memory.source.who !== 'observed') {
    notes.push(`No reason recorded (Mnemos shows it as "why: not given"). In your reply, ask the person in one short question why this rule exists; if they answer, add it with update {"id":"${memory.id}","patch":{"rationale":"<their reason>"},"reason":"the person explained why"}. Don't fill it in yourself.`);
  }
  if (redactions.length) notes.push(`Secrets removed before saving (${redactions.join(', ')}); the memory keeps [redacted] in their place.`);
  // Job 5: the person's own instructions on the same subject. Mnemos can't tell whether they agree.
  let related = [];
  try { related = relatedInstructions(store.root, memory.statement); } catch { /* unreadable: skip */ }
  if (related.length) {
    notes.push([
      'Hand-written instructions on a similar subject (Mnemos cannot tell whether they agree with this memory):',
      ...related.map((r) => `  ${r.file}:${r.line} "${r.text}"`),
      'If one says the opposite or is now covered by this memory, tell the person and propose changing or removing it. Never edit their own instructions without their agreement.',
    ].join('\n'));
  }
  const saved = store.get(memory.id);
  return ok([`Saved ${saved.id}.`, formatMemory(saved), ...notes].join('\n'));
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const isShared = (m) => m.visibility !== 'local';

function recall(store, args) {
  const limit = args.limit ?? 10;
  if (args.id) {
    const m = store.get(args.id);
    if (!m) return fail(`No memory ${args.id}.\n${HINTS.not_found}`);
    const hist = m.history.slice(-5).map((h) => `  rev ${h.rev} ${h.at} ${h.event}${h.reason ? `: ${h.reason}` : ''}`).join('\n');
    return ok(`${formatMemory(m, { full: true })}\n  history (latest):\n${hist}`);
  }
  const status = args.status?.length ? args.status : ['active', 'stale'];
  const { memories, problems } = store.list({ status, kind: args.kind });
  const words = (args.text || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  const idsAt = (at) => new Set(store.list({ status, at }).memories.map((x) => x.id));
  const pathIds = args.path ? idsAt({ path: args.path }) : null;
  const commandIds = args.command ? idsAt({ command: args.command }) : null;
  const filtered = memories.filter((m) => {
    if (pathIds && !pathIds.has(m.id)) return false;
    if (commandIds && !commandIds.has(m.id)) return false;
    if (words.length) {
      const hay = `${m.statement} ${m.rationale ?? ''} ${m.scope.tasks.join(' ')} ${m.scope.commands.join(' ')}`.toLowerCase();
      if (!words.some((w) => hay.includes(w))) return false;
    }
    return true;
  });
  const shown = filtered.slice(0, limit);
  const head = filtered.length
    ? `${filtered.length} memor${filtered.length === 1 ? 'y' : 'ies'} found${filtered.length > shown.length ? ` (showing ${shown.length})` : ''} (status: ${status.join(', ')}):`
    : `Nothing found (status: ${status.join(', ')}). The project has no memory matching this yet.`;
  const warn = problems.length ? `\nNote: ${problems.length} memory file(s) could not be read; run status for details.` : '';
  return ok([head, ...shown.map((m) => formatMemory(m))].join('\n\n') + warn);
}

function update(store, args) {
  const m = store.update(args.id, args.patch, { reason: args.reason, expectedRevision: args.expected_revision });
  return ok(`Updated ${m.id} (now rev ${m.revision}).\n${formatMemory(m)}`);
}

function retire(store, args) {
  const m = store.retire(args.id, { reason: args.reason, expectedRevision: args.expected_revision });
  return ok(`Retired ${m.id}. It is kept in history and no longer delivered.\n${formatMemory(m)}`);
}

function restore(store, args) {
  const m0 = store.get(args.id);
  if (m0 && ['stale', 'expired'].includes(m0.lifecycle.status)) {
    const probe = projectProbe(store.root);
    if (m0.lifecycle.status === 'stale') {
      const missing = checkAnchors(m0, { probe });
      if (missing.length) return fail(`Not restored: ${args.id} still depends on something that is gone (${missing.join('; ')}). Call update first to fix or remove those anchors or scope paths, then restore; otherwise Mnemos would flag it again.`);
    }
    if (m0.lifecycle.status === 'expired') {
      const u = checkUntil(m0, { probe, git: projectGit(store.root), now: () => new Date() });
      if (u.met) return fail(`Not restored: its end condition is still met (${u.fact}). Call update with a new "until" (or null) first, then restore.`);
    }
  }
  const m = store.reactivate(args.id, { reason: args.reason, expectedRevision: args.expected_revision });
  return ok(`Restored ${m.id}; it is active again.\n${formatMemory(m)}`);
}

function reportViolation(store, args) {
  const { memory: m, escalated } = store.recordViolation(args.id, { evidence: args.evidence });
  const e = m.enforcement;
  let note;
  if (escalated) note = `This rule was broken ${e.violations.length} times: it now BLOCKS matching actions before they run.`;
  else if (e.level === 'block') note = 'This rule already blocks matching actions.';
  else if (e.level === 'remind' && e.match) note = `Violation ${e.violations.length} of ${e.block_after}: at ${e.block_after} it starts blocking.`;
  else note = 'Recorded. This rule has no checkable match, so it can remind but never block; consider update with enforcement.match.';
  return ok(`${note}\n${formatMemory(m)}`);
}

function forget(store, args) {
  if (args.person_confirmed !== true) return fail('Not deleted: forget needs person_confirmed: true, set only when the person asked to delete this memory. Otherwise use retire.');
  const gone = store.forget(args.id);
  return gone ? ok(`Deleted ${args.id} for good.`) : fail(`No memory ${args.id}.\n${HINTS.not_found}`);
}

function status(store, args = {}) {
  if (args.path || args.command || args.task) return ok(explainAt(store, args));
  const { memories, problems } = store.list();
  const count = (f) => memories.filter(f).length;
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, count((m) => m.lifecycle.status === s)]));
  const active = memories.filter((m) => m.lifecycle.status === 'active');
  const byKind = Object.fromEntries(KINDS.map((k) => [k, active.filter((m) => m.kind === k).length]));
  const blocking = active.filter((m) => m.enforcement.level === 'block');
  const why = { existing_store: 'an existing .mnemos/ folder', git_root: 'the git repository root', launch_dir: 'the folder Claude Code was started in (no git repository found)' }[store.rootInfo.via];
  const lines = [
    `Project root: ${store.root} (${why})`,
    `Store: ${store.dir}${memories.length || problems.length ? '' : ' (not created yet: the first remember creates it)'}`,
    `Memories: ${memories.length} — ${STATUSES.map((s) => `${s} ${byStatus[s]}`).join(', ')}`,
    `Active by kind: ${KINDS.map((k) => `${k} ${byKind[k]}`).join(', ')}`,
    `Shared (committed): ${count((m) => m.visibility !== 'local')}; local (this machine only): ${count((m) => m.visibility === 'local')}`,
    `Blocking rules: ${blocking.length ? blocking.map((m) => `${m.id} (${m.statement})`).join('; ') : 'none'}`,
    `Waiting for review (stale, not applied): ${memories.filter((m) => m.lifecycle.status === 'stale').map((m) => `${m.id} (${m.lifecycle.status_reason || 'no reason'})`).join('; ') || 'none'}`,
  ];
  lines.push(...instructionLines(store, active));
  if (memories.length) {
    let n = 0;
    let kept = 0;
    try { ({ counted: n, kept } = reviewFindings(store)); } catch { /* unreadable: skip */ }
    lines.push(`Needs a look: ${n ? `${n} item(s); the person can run /mnemos:review` : 'nothing'}${kept ? ` (${kept} kept as is by the person)` : ''}`);
  }
  if (problems.length) lines.push(`Unreadable files: ${problems.map((p) => `${p.file}: ${p.error}`).join('; ')}`);
  return ok(lines.join('\n'));
}

/**
 * Job 3 made visible: which memories apply at a path, command or task, and how each one reaches
 * Claude there. Mirrors what the hooks and Claude Code do; it doesn't deliver anything.
 */
function explainAt(store, { path: p, command, task }) {
  const at = { ...(p ? { path: p } : {}), ...(command ? { command } : {}), ...(task ? { text: task } : {}) };
  const where = [p && `path ${p}`, command && `command "${command}"`, task && `task "${task}"`].filter(Boolean).join(', ');
  const here = store.list({ status: 'active', at }).memories;
  const notApplied = store.list({ status: ['stale', 'expired'], at }).memories;
  const rendering = readConfig(store).render;
  const on = rendering ? readRendered(store.root) : { claudeMd: null, rules: [] };
  const inFile = (m) => {
    if (on.claudeMd && !on.claudeMd.handEdited && on.claudeMd.ids.includes(m.id)) return `${on.claudeMd.file} (Mnemos section, loaded in every session)`;
    const r = on.rules.find((x) => !x.handEdited && x.ids.includes(m.id));
    return r ? `${r.file} (Claude Code loads it when a matching file is read)` : null;
  };
  const hookWhen = (m) => {
    const ways = [];
    if (m.scope.global) ways.push('at session start');
    if (p && !m.scope.global && m.scope.paths.length) ways.push('when Claude reads or edits a matching file');
    if (command && m.scope.commands.length) ways.push('before the command runs');
    if (task && m.scope.tasks.length) ways.push('when the person\'s message mentions it');
    return `a Mnemos hook ${ways.join(' / ') || 'at the matching moment'}${m.visibility === 'local' ? ' (local memory: never written to shared files)' : ''}`;
  };
  const enforcement = (m) => {
    const e = m.enforcement;
    if (e.level === 'block') return ' Enforced: Mnemos denies matching actions.';
    if (e.level === 'remind' && e.match) return ` Enforced: Mnemos stops the first matching action once (blocks after ${e.block_after} breaks; ${e.violations.length} so far).`;
    return '';
  };
  const scoped = here.filter((m) => !m.scope.global);
  const global = here.filter((m) => m.scope.global);
  const lines = [`At ${where}:`];
  if (!scoped.length) lines.push('No memory is scoped here.');
  else {
    lines.push(`${scoped.length} memor${scoped.length === 1 ? 'y applies' : 'ies apply'} here:`);
    for (const m of scoped) lines.push(`- ${m.id} ${m.statement}\n  scope: ${describeScope(m.scope)}\n  reaches Claude via: ${inFile(m) ?? hookWhen(m)}.${enforcement(m)}`);
  }
  if (global.length) {
    lines.push(`Project-wide (apply everywhere, including here): ${global.length}`);
    for (const m of global) lines.push(`- ${m.id} ${m.statement} — via ${inFile(m) ?? hookWhen(m)}.${enforcement(m)}`);
  }
  if (notApplied.length) {
    lines.push('Would apply here but are not applied:');
    for (const m of notApplied) lines.push(`- ${m.id} [${m.lifecycle.status}] ${m.statement} — ${m.lifecycle.status_reason || m.lifecycle.status}`);
  }
  if (!rendering) lines.push('Rendering is off (.mnemos/config.json "render": false): every memory reaches Claude through hooks.');
  lines.push('A hook delivers a memory once per session (again after /clear or compaction); memories already loaded from an instruction file are not repeated.');
  return lines.join('\n');
}

function review(store, args) {
  if (!store.hasStore()) return ok('Mnemos review: this project has no memories yet (.mnemos/ does not exist). Nothing to review.');
  return ok(formatReview(reviewFindings(store), { only: args.only }));
}

function keep(store, args) {
  if (args.person_confirmed !== true) return fail('Not recorded: keep needs person_confirmed: true, set only when the person explicitly chose to keep the finding as is.');
  if (!Array.isArray(args.keys) || !args.keys.length) return fail('Not recorded: keys must be a non-empty list of finding keys from review.');
  if (!store.hasStore()) return fail('Not recorded: this project has no memories yet.');
  const { kept, unknown } = keepFindings(store, args.keys);
  if (!kept.length) return fail(`Not recorded: no current finding has ${unknown.join(', ')}. What it was about may have changed; run review again.`);
  const lines = [`Kept as is (${kept.length}); not shown again until what it is about changes:`, ...kept.map((f) => `- ${f.facts}`)];
  if (unknown.length) lines.push(`Not found (changed since the review?): ${unknown.join(', ')}.`);
  return ok(lines.join('\n'));
}

/** Where the active memories reach Claude, and what is on disk. */
function instructionLines(store, active) {
  if (!readConfig(store).render) return ['Instruction files: rendering is off (.mnemos/config.json "render": false); every memory is delivered by hooks.'];
  const plan = planInstructions(active);
  const on = readRendered(store.root);
  const edited = [on.claudeMd, ...on.rules].filter((f) => f?.handEdited).map((f) => f.file);
  return [
    `Instruction files: CLAUDE.md section ${plan.claudeMd.length} rule(s)${plan.overflow.length ? ` (+${plan.overflow.length} over the ${MAX_CLAUDE_MD_RULES}-line limit, delivered by hooks)` : ''}; ${RULES_DIR}/ ${plan.rules.length} file(s)${plan.rules.length ? ` (${plan.rules.map((g) => g.file.split('/').pop()).join(', ')})` : ''}; hooks only (commands, tasks, local) ${plan.hooksOnly.length}.`,
    `Edited by hand, waiting to be turned into memories: ${edited.length ? edited.join(', ') : 'none'}`,
  ];
}

function render(store, args) {
  const r = renderInstructions(store, { acceptHandEdits: args.accept_hand_edits === true });
  if (r.disabled) return ok('Rendering is off for this project (.mnemos/config.json "render": false). Nothing was written; hooks deliver every memory.');
  const p = r.plan;
  const lines = [
    `CLAUDE.md section: ${p.claudeMd.length} project-wide rule(s). ${RULES_DIR}/: ${p.rules.length} file(s). Delivered by hooks only: ${p.hooksOnly.length + p.overflow.length}.`,
    renderNote(r) ?? 'Everything was already up to date.',
  ];
  return ok(lines.join('\n'));
}

const HANDLERS = { remember, recall, update, retire, restore, report_violation: reportViolation, forget, render, review, keep, status };
const ACTION = {
  remember: 'Not saved', recall: 'Recall failed', update: 'Not updated', retire: 'Not retired', restore: 'Not restored',
  report_violation: 'Not recorded', forget: 'Not deleted', render: 'Not rendered', review: 'Review failed', keep: 'Not recorded', status: 'Status failed',
};
/** Tools after which the instruction files may need rewriting. */
const RENDER_AFTER = new Set(['remember', 'update', 'retire', 'restore', 'report_violation', 'forget']);

/**
 * Runs one tool call. Never throws: problems come back as { isError: true } results with a hint.
 * ctx: { env, now, session, gitAuthor, platform } — the server passes the real ones.
 */
export function callTool(name, rawArgs, ctx = {}) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return null; // the server turns this into a protocol error
  const checked = checkArgs(tool, rawArgs);
  if (checked.error) return fail(`${ACTION[name]}: ${checked.error}`);
  let store;
  try {
    store = openStore({ env: ctx.env ?? process.env, ...(ctx.now ? { now: ctx.now } : {}), ...(ctx.projectDir ? { projectDir: ctx.projectDir } : {}), ...(ctx.homeDir !== undefined ? { homeDir: ctx.homeDir } : {}) });
  } catch (e) {
    return errorResult(e, 'Mnemos cannot open the project store');
  }
  let result;
  try {
    result = HANDLERS[name](store, checked.args, { gitAuthor: ctx.gitAuthor === undefined ? gitUserName : ctx.gitAuthor, session: ctx.session });
  } catch (e) {
    return errorResult(e, ACTION[name]);
  }
  // Job 5: a memory changed -> CLAUDE.md's Mnemos section and .claude/rules/mnemos/ follow.
  if (RENDER_AFTER.has(name) && !result.isError && store.hasStore()) {
    let note;
    try { note = renderNote(renderInstructions(store)); } catch (e) { note = `Instruction files not updated: ${e.message}`; }
    if (note) result.content[0].text += `\n${note}`;
  }
  return result;
}

/** For tests: forget cached git names. */
export function _resetCaches() { gitNameCache = new Map(); }
