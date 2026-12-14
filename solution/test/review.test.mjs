// /mnemos:review and /mnemos:status — the person-facing side of the six jobs.
// Memories saved through the real tools, events played through the real hook, files on disk.
//
//   Mnemos finds facts (read-only); Claude recommends; the person decides.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callTool } from '../mcp/tools.mjs';
import { handleEvent } from '../hooks/mnemos-hook.mjs';
import { openStore } from '../lib/store.mjs';
import { reviewFindings, formatReview, reviewReminder, unusedFact, REMINDER_MIN } from '../lib/review.mjs';
import { onStop } from '../lib/capture.mjs';
import { tempProject } from './helpers.mjs';

/** The question the Stop hook would ask Claude about one pending item. */
const describePending = (item) => onStop({ data: { pending: [{ ...item, at: '2026-12-13T10:00:00.000Z' }] } });

const DAY = 24 * 60 * 60 * 1000;
const PREFIX = 'mcp__plugin_mnemos_memory__';

function project({ claudeMd = '# Contoso portal\n\nWork in small commits.\n' } = {}) {
  const root = tempProject();
  for (const d of ['.git', 'site/web-templates', 'site/web-pages', '.portalconfig', 'scripts']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(root, 'site/web-templates/Header.html'), '<header></header>\n');
  fs.writeFileSync(path.join(root, 'scripts/deploy.ps1'), 'pac pages upload\n');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { build: 'vite build' } }));
  if (claudeMd != null) fs.writeFileSync(path.join(root, 'CLAUDE.md'), claudeMd);
  let t = Date.parse('2026-12-13T10:00:00.000Z');
  const now = () => new Date((t += 1000));
  const advance = (days) => { t += days * DAY; };
  const pluginData = tempProject();
  const env = { CLAUDE_PROJECT_DIR: root, CLAUDE_PLUGIN_DATA: pluginData };
  const ctx = { env, now, gitAuthor: () => 'Ana', homeDir: null };
  const call = (name, args) => { const r = callTool(name, args, ctx); return { ...r, text: r.content.map((c) => c.text).join('\n') }; };
  const idOf = (r) => r.text.match(/mn_\d{8}_[0-9a-f]{6}/)[0];
  const store = () => openStore({ projectDir: root, env, now, homeDir: null });
  const hook = (event, fields = {}) => handleEvent({ hook_event_name: event, session_id: 's1', cwd: root, ...fields }, { env, now, homeDir: null });
  const findings = () => reviewFindings(store(), { now }).findings;
  const types = () => findings().map((f) => f.type);
  return { root, now, advance, call, idOf, store, hook, findings, types, abs: (p) => path.join(root, p) };
}

const rule = (statement, extra = {}) => ({ kind: 'rule', statement, rationale: 'The team agreed.', scope: { paths: ['site/**'] }, source: { who: 'user' }, ...extra });

// ---------------------------------------------------------------- review: what it finds

test('review: a clean store has nothing to look at, and an empty project says so', () => {
  const p = project();
  assert.match(p.call('review', {}).text, /no memories yet/);
  p.call('remember', rule('Include the header with the Header web template.'));
  assert.deepEqual(p.types(), []);
  assert.match(p.call('review', {}).text, /nothing needs attention/);
});

test('review: a rule saved without a reason is found; an observed lesson is not', () => {
  const p = project();
  const id = p.idOf(p.call('remember', { ...rule('Use tabs in web templates.'), rationale: undefined }));
  p.call('remember', { kind: 'lesson', statement: 'Run pac auth list before pac pages upload.', scope: { commands: ['pac pages upload'] }, source: { who: 'observed' } });
  const f = p.findings().filter((x) => x.type === 'no_reason');
  assert.equal(f.length, 1);
  assert.deepEqual(f[0].ids, [id]);
  assert.match(f[0].options.join(' '), /ask the person why/);
});

test('review: two memories that may say the same thing are paired, once', () => {
  const p = project();
  const a = p.idOf(p.call('remember', rule('Never edit generated files in .portalconfig.', { scope: { paths: ['.portalconfig/**'] } })));
  const b = p.idOf(p.call('remember', { ...rule('Never edit the generated files in .portalconfig folder.', { scope: { paths: ['.portalconfig/**'] } }), resolution: { force_new: true } }));
  const f = p.findings().filter((x) => x.type === 'overlap');
  assert.equal(f.length, 1);
  assert.deepEqual(f[0].ids.sort(), [a, b].sort());
  assert.match(f[0].facts, /much the same thing/);
});

test('review: a stale memory is listed with what is gone, and nothing is retired', () => {
  const p = project();
  const id = p.idOf(p.call('remember', rule('Deploy with scripts/deploy.ps1.', { scope: { commands: ['pac pages upload'] }, anchors: [{ type: 'path', value: 'scripts/deploy.ps1' }] })));
  fs.unlinkSync(p.abs('scripts/deploy.ps1'));
  p.hook('SessionStart', { source: 'startup' });
  const f = p.findings().find((x) => x.type === 'stale');
  assert.deepEqual(f.ids, [id]);
  assert.match(f.facts, /deploy\.ps1/);
  assert.match(f.options.join(' '), /only if the person agrees/);
  assert.equal(p.store().get(id).lifecycle.status, 'stale');
});

test('review: unused means 30 days never delivered or 60 days since, counted on this machine only', () => {
  const p = project();
  const quiet = p.idOf(p.call('remember', rule('Name web pages in kebab case.', { scope: { paths: ['site/web-pages/**'] } })));
  const used = p.idOf(p.call('remember', rule('Use Liquid includes for the header.', { scope: { paths: ['site/web-templates/**'] } })));
  const guarded = p.idOf(p.call('remember', rule('Never edit .portalconfig.', { scope: { paths: ['.portalconfig/**'] }, enforcement: { level: 'remind', match: { tool: 'Edit|Write', path_glob: '.portalconfig/**' } } })));
  // This machine starts counting: Claude Code loads the header rule's file when a template is read.
  p.hook('InstructionsLoaded', { file_path: p.abs('.claude/rules/mnemos/site-web-templates.md'), memory_type: 'Project', load_reason: 'path_glob_match' });
  assert.ok(p.store().stats(used), 'delivery was counted');
  p.advance(29);
  assert.ok(!p.types().includes('unused'), 'not yet: 29 days');
  p.advance(2);
  let unused = p.findings().filter((x) => x.type === 'unused');
  assert.deepEqual(unused.map((x) => x.ids[0]), [quiet], 'the enforced rule never counts as unused');
  assert.match(unused[0].facts, /never delivered on this machine in the 31 days/);
  p.advance(30);
  unused = p.findings().filter((x) => x.type === 'unused');
  assert.deepEqual(unused.map((x) => x.ids[0]).sort(), [quiet, used].sort());
  assert.match(unused.find((x) => x.ids[0] === used).facts, /last delivered on this machine 61 days ago/);
  assert.ok(!unused.some((x) => x.ids[0] === guarded));
  assert.match(formatReview(reviewFindings(p.store(), { now: p.now })), /on this machine only/);
});

test('review: Stop does not ask Claude to fix things during a review, narrowed or not', () => {
  for (const only of [undefined, ['no_reason']]) {
    const p = project();
    p.call('remember', rule('Deploy with scripts/deploy.ps1.', { scope: { commands: ['pac pages upload'] }, anchors: [{ type: 'path', value: 'scripts/deploy.ps1' }] }));
    fs.unlinkSync(p.abs('scripts/deploy.ps1'));
    p.hook('SessionStart', { source: 'startup' }); // queues the stale memory for Stop
    p.hook('PostToolUse', { tool_name: `${PREFIX}review`, tool_input: only ? { only } : {}, tool_response: { content: [] } });
    const stop = p.hook('Stop', {});
    assert.equal(stop, null, `only=${only}`);
  }
});

test('review: an old memory is not "unused" on a machine that only just started counting (fresh clone)', () => {
  const m = { id: 'mn_20260101_aaaaaa', created_at: '2026-01-01T00:00:00.000Z', history: [], enforcement: { level: 'inform', match: null } };
  const now = () => new Date('2026-12-13T00:00:00.000Z');
  assert.equal(unusedFact(m, { stat: null, statsSince: null, now }), null, 'nothing counted yet');
  assert.equal(unusedFact(m, { stat: null, statsSince: '2026-12-01T00:00:00.000Z', now }), null, '12 days of counting');
  assert.match(unusedFact(m, { stat: null, statsSince: '2026-11-01T00:00:00.000Z', now }), /since this machine started counting/);
});

test('review: hand-written lines — every outdated one (also those raised before), and lines on the same subject', () => {
  const p = project({ claudeMd: '# Portal\n\nRun `scripts/old-deploy.ps1` to deploy.\nAlways include the header web template with Liquid includes.\n' });
  const id = p.idOf(p.call('remember', rule('Include the header web template with Liquid includes.', { scope: { global: true } })));
  p.hook('SessionStart', { source: 'startup' }); // raises the outdated line once
  const f = p.findings();
  const outdated = f.filter((x) => x.type === 'outdated_instruction');
  assert.equal(outdated.length, 1);
  assert.match(outdated[0].facts, /CLAUDE\.md:3 .*old-deploy\.ps1/);
  const same = f.filter((x) => x.type === 'instruction_overlap');
  assert.equal(same.length, 1);
  assert.deepEqual(same[0].ids, [id]);
  assert.match(same[0].facts, /CLAUDE\.md:4/);
});

test('review: a hand edit of the Mnemos section comes first', () => {
  const p = project();
  p.call('remember', { ...rule('Never commit .env files.'), scope: { global: true }, rationale: undefined });
  const cm = p.abs('CLAUDE.md');
  fs.writeFileSync(cm, fs.readFileSync(cm, 'utf8').replace('- Never commit .env files.', '- Never commit .env or .env.local files.'));
  const f = p.findings();
  assert.equal(f[0].type, 'hand_edited');
  assert.equal(f[0].file, 'CLAUDE.md');
  assert.ok(f.some((x) => x.type === 'no_reason'));
});

test('review: blocking rules, old known issues and recent expiries are listed but do not count toward the reminder', () => {
  const p = project();
  p.call('remember', rule('Never run pac solution import with --force-overwrite.', { scope: { commands: ['pac solution import'] }, enforcement: { level: 'block', match: { tool: 'Bash', command_regex: '^pac solution import\\b.*--force-overwrite' } } }));
  p.call('remember', { kind: 'known_issue', statement: 'The contact form loses the subject field on Safari.', rationale: 'Reported by QA.', scope: { paths: ['site/web-pages/**'] }, source: { who: 'user' } });
  p.call('remember', rule('Freeze the checkout pages.', { scope: { paths: ['site/web-templates/**'] }, until: { type: 'file_exists', value: 'site/checkout-v2.md' } }));
  p.advance(31);
  fs.writeFileSync(p.abs('site/checkout-v2.md'), 'done\n');
  p.hook('SessionStart', { source: 'startup' }); // expires the freeze
  const { findings, counted } = reviewFindings(p.store(), { now: p.now });
  for (const t of ['blocking', 'known_issue', 'ended']) assert.ok(findings.some((x) => x.type === t && !x.counts), t);
  assert.equal(counted, findings.filter((x) => x.counts).length);
  assert.ok(!findings.filter((x) => x.counts).some((x) => ['blocking', 'known_issue', 'ended'].includes(x.type)));
});

test('review: a project-wide rule that names a folder is suggested for narrowing', () => {
  const p = project();
  const id = p.idOf(p.call('remember', rule('Keep `site/web-templates/` free of inline styles.', { scope: { global: true } })));
  const f = p.findings().find((x) => x.type === 'placement');
  assert.deepEqual(f.ids, [id]);
});

test('review: the tool is read-only — memories, instruction files and stats are untouched', () => {
  const p = project({ claudeMd: '# Portal\n\nRun `scripts/old.ps1`.\n' });
  p.call('remember', { ...rule('Use tabs in templates.'), rationale: undefined });
  p.call('remember', { ...rule('Never edit .portalconfig.', { scope: { global: true } }) });
  const snap = () => {
    const files = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else files.push([path.relative(p.root, f), fs.readFileSync(f, 'utf8')]); } };
    walk(p.root);
    return files.sort((a, b) => a[0].localeCompare(b[0]));
  };
  const before = snap();
  const r = p.call('review', {});
  assert.ok(!r.isError);
  assert.match(r.text, /read-only: nothing was changed/);
  assert.match(r.text, /never retire or forget a memory on your own/);
  assert.deepEqual(snap(), before);
});

test('review: "only" narrows the answer; the summary counts each group', () => {
  const p = project();
  p.call('remember', { ...rule('Use tabs in templates.'), rationale: undefined });
  p.call('remember', rule('Keep `site/web-templates/` small.', { scope: { global: true } }));
  const all = p.call('review', {}).text;
  assert.match(all, /Summary:\n- Rules saved without a reason: 1\n- Project-wide rules: budget and scope: 1/);
  const only = p.call('review', { only: ['no_reason'] }).text;
  assert.match(only, /Rules saved without a reason/);
  assert.doesNotMatch(only, /budget and scope/);
});

// ---------------------------------------------------------------- the weekly reminder

function backlog(p, n = REMINDER_MIN) {
  for (let i = 0; i < n; i++) p.call('remember', { kind: 'rule', statement: `Rule number ${['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'][i]} applies to ${['pages', 'flows', 'tables', 'forms', 'views', 'apps'][i]}.`, scope: { paths: [`area${i}/**`] }, source: { who: 'user' } });
}

test('reminder: shown to the person (not Claude) at a fresh start when 5+ things wait, then not again that week', () => {
  const p = project();
  backlog(p);
  const first = p.hook('SessionStart', { source: 'startup' });
  assert.match(first.systemMessage, /^Mnemos: 5 things .* \/mnemos:review .*won't repeat this week/);
  assert.doesNotMatch(first.hookSpecificOutput?.additionalContext ?? '', /mnemos:review/, 'Claude is not asked to bring it up');
  assert.equal(p.hook('SessionStart', { source: 'startup' })?.systemMessage, undefined, 'ignored/dismissed: not again the same week');
  p.advance(6);
  assert.equal(p.hook('SessionStart', { source: 'startup' })?.systemMessage, undefined, 'day 6: still the same week');
  p.advance(1);
  assert.match(p.hook('SessionStart', { source: 'startup' }).systemMessage, /mnemos:review/, 'a week later');
});

test('reminder: never after resume, /clear or compaction; never under 5 items; and a review resets the week', () => {
  const p = project();
  backlog(p, 4);
  assert.equal(p.hook('SessionStart', { source: 'startup' })?.systemMessage, undefined, '4 items');
  backlog(p, 5); // the fifth one
  for (const source of ['resume', 'clear', 'compact']) assert.equal(p.hook('SessionStart', { source })?.systemMessage, undefined, source);
  // The person runs /mnemos:review: Claude calls the review tool.
  p.hook('PostToolUse', { tool_name: `${PREFIX}review`, tool_input: {}, tool_response: { content: [] } });
  assert.equal(p.hook('SessionStart', { source: 'startup' })?.systemMessage, undefined, 'reviewed this week');
  p.advance(7);
  assert.match(p.hook('SessionStart', { source: 'startup' }).systemMessage, /mnemos:review/);
});

test('reminder: off with .mnemos/config.json {"review_reminder": false}', () => {
  const p = project();
  backlog(p);
  fs.writeFileSync(p.abs('.mnemos/config.json'), JSON.stringify({ review_reminder: false }));
  assert.equal(reviewReminder(p.store(), { now: p.now }), null);
  assert.equal(p.hook('SessionStart', { source: 'startup' })?.systemMessage, undefined);
});

// ---------------------------------------------------------------- status at a place

test('status at a path: what applies, how it arrives, and what would apply but is stale', () => {
  const p = project();
  const tpl = p.idOf(p.call('remember', rule('Include the header with the Header web template.', { scope: { paths: ['site/web-templates/**'] } })));
  const mine = p.idOf(p.call('remember', { ...rule('Preview templates on my dev portal.', { scope: { paths: ['site/web-templates/**'] } }), visibility: 'local' }));
  const glob = p.idOf(p.call('remember', rule('Write commit messages in English.', { scope: { global: true } })));
  const gone = p.idOf(p.call('remember', rule('Footer must mirror the navigation links.', { scope: { paths: ['site/web-templates/**'] }, anchors: [{ type: 'path', value: 'site/web-templates/Footer.html' }] })));
  p.hook('SessionStart', { source: 'startup' }); // Footer.html doesn't exist: stale
  const t = p.call('status', { path: 'site/web-templates/Header.html' }).text;
  assert.match(t, new RegExp(`${tpl}[\\s\\S]*reaches Claude via: \\.claude/rules/mnemos/site-web-templates\\.md`));
  assert.match(t, new RegExp(`${mine}[\\s\\S]*a Mnemos hook when Claude reads or edits a matching file \\(local memory`));
  assert.match(t, new RegExp(`Project-wide[\\s\\S]*${glob}.*CLAUDE\\.md \\(Mnemos section`));
  assert.match(t, new RegExp(`not applied:\\n- ${gone} \\[stale\\]`));
});

test('status at a command or task: hooks, enforcement, and nothing scoped there', () => {
  const p = project();
  const id = p.idOf(p.call('remember', rule('Never import with --force-overwrite.', { scope: { commands: ['pac solution import'] }, enforcement: { level: 'remind', match: { tool: 'Bash', command_regex: '--force-overwrite' }, block_after: 2 } })));
  const c = p.call('status', { command: 'pac solution import --path out.zip' }).text;
  assert.match(c, new RegExp(`${id}[\\s\\S]*a Mnemos hook before the command runs\\. Enforced: Mnemos stops the first matching action once \\(blocks after 2 breaks; 0 so far\\)`));
  p.call('remember', rule('Bump the version before a release.', { scope: { tasks: ['release'] } }));
  assert.match(p.call('status', { task: 'cut the release' }).text, /when the person's message mentions it/);
  assert.match(p.call('status', { path: 'docs/readme.md' }).text, /No memory is scoped here/);
});

test('status overview points at /mnemos:review when something waits', () => {
  const p = project();
  p.call('remember', { ...rule('Use tabs in templates.'), rationale: undefined });
  assert.match(p.call('status', {}).text, /Needs a look: 1 item\(s\); the person can run \/mnemos:review/);
});

// ---------------------------------------------------------------- skills and wording

const here = path.dirname(fileURLToPath(import.meta.url));
const skill = (name) => fs.readFileSync(path.join(here, '..', 'skills', name, 'SKILL.md'), 'utf8');
const frontmatter = (text) => /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)[1];

test('skills: only the person can start review; Claude may use status', () => {
  assert.match(frontmatter(skill('review')), /^disable-model-invocation: true$/m);
  assert.match(frontmatter(skill('review')), /^name: review$/m);
  assert.doesNotMatch(frontmatter(skill('status')), /disable-model-invocation/);
  assert.match(frontmatter(skill('status')), /^name: status$/m);
  assert.match(skill('review'), /Never retire or forget a memory they didn't approve/);
  assert.match(skill('status'), /don't add the rule yourself/);
});

test('no automatic retiring: the stale and hand-edit questions say to ask the person', () => {
  const stale = describePending({ type: 'stale_anchor', memory: 'mn_20261213_aaaaaa', statement: 'x', missing: ['gone'] });
  assert.match(stale, /don't retire it yourself: tell the person and propose retiring it/);
  const edited = describePending({ type: 'hand_edited', file: 'CLAUDE.md', added: [], missing: [{ id: 'mn_20261213_aaaaaa', statement: 'x' }] });
  assert.match(edited, /don't retire it yourself: ask the person/);
});

// ---------------------------------------------------------------- keep as is

const keyOf = (p, type) => p.findings().find((f) => f.type === type).key;
const keep = (p, ...keys) => p.call('keep', { keys, person_confirmed: true });
const noReason = (p, statement = 'Use tabs in templates.') => p.idOf(p.call('remember', { ...rule(statement), rationale: undefined }));

test('keep as is: the finding leaves reviews, counts and status; the memory is untouched', () => {
  const p = project();
  const id = noReason(p);
  const key = keyOf(p, 'no_reason');
  assert.match(p.call('review', {}).text, new RegExp(`Key: ${key}`));
  const before = JSON.stringify(p.store().get(id));
  const r = keep(p, key);
  assert.ok(!r.isError, r.text);
  assert.match(r.text, /Kept as is \(1\)/);
  assert.equal(JSON.stringify(p.store().get(id)), before, 'no new state, revision or history');
  assert.deepEqual(p.types(), []);
  assert.match(p.call('review', {}).text, /nothing needs attention.*1 finding\(s\) the person chose to keep as is/);
  assert.match(p.call('status', {}).text, /Needs a look: nothing \(1 kept as is by the person\)/);
  assert.match(fs.readFileSync(p.abs('.mnemos/.gitignore'), 'utf8'), /state\//);
});

test('keep as is: only with an explicit choice, and only for a finding that exists now', () => {
  const p = project();
  noReason(p);
  const key = keyOf(p, 'no_reason');
  assert.ok(p.call('keep', { keys: [key], person_confirmed: false }).isError);
  assert.ok(p.call('keep', { keys: [key] }).isError);
  assert.ok(p.call('keep', { keys: ['rf_0000000000'], person_confirmed: true }).isError);
  assert.ok(p.call('keep', { keys: [], person_confirmed: true }).isError);
  assert.deepEqual(p.types(), ['no_reason']);
});

test('keep as is: comes back when the memory changes', () => {
  const p = project();
  const id = noReason(p);
  keep(p, keyOf(p, 'no_reason'));
  p.call('update', { id, patch: { statement: 'Use tabs, never spaces, in templates.' }, reason: 'person reworded it' });
  assert.deepEqual(p.types(), ['no_reason']);
});

test('keep as is: an overlap comes back when either memory changes', () => {
  const p = project();
  p.call('remember', rule('Never edit generated files in .portalconfig.', { scope: { paths: ['.portalconfig/**'] } }));
  const b = p.idOf(p.call('remember', { ...rule('Never edit the generated files in .portalconfig folder.', { scope: { paths: ['.portalconfig/**'] } }), resolution: { force_new: true } }));
  keep(p, keyOf(p, 'overlap'));
  assert.ok(!p.types().includes('overlap'));
  p.call('update', { id: b, patch: { rationale: 'pac regenerates them.' }, reason: 'added' });
  assert.ok(p.types().includes('overlap'));
});

test('keep as is: a hand-written line stays kept when it moves, and comes back when its text changes', () => {
  const p = project({ claudeMd: '# Portal\n\nRun `scripts/old-deploy.ps1` to deploy.\n' });
  p.call('remember', rule('Include the header with Liquid.'));
  keep(p, keyOf(p, 'outdated_instruction'));
  const cm = () => fs.readFileSync(p.abs('CLAUDE.md'), 'utf8');
  fs.writeFileSync(p.abs('CLAUDE.md'), `# Portal\n\nMore notes.\n\nRun \`scripts/old-deploy.ps1\` to deploy.\n`);
  assert.ok(!p.types().includes('outdated_instruction'), 'same line, moved');
  fs.writeFileSync(p.abs('CLAUDE.md'), cm().replace('to deploy.', 'to deploy to test.'));
  assert.ok(p.types().includes('outdated_instruction'), 'the instruction changed');
});

test('keep as is: a kept hand edit is not asked about at later sessions; a further edit is', () => {
  const p = project();
  p.call('remember', rule('Never commit .env files.', { scope: { global: true } }));
  const cm = p.abs('CLAUDE.md');
  fs.writeFileSync(cm, fs.readFileSync(cm, 'utf8').replace('- Never commit .env files.', '- Never commit any .env files.'));
  keep(p, keyOf(p, 'hand_edited'));
  p.hook('SessionStart', { source: 'startup', session_id: 's2' });
  assert.equal(p.hook('Stop', { session_id: 's2' }), null, 'not asked again');
  fs.appendFileSync(cm, '\nAn unrelated note outside the section.\n');
  assert.ok(!p.types().includes('hand_edited'), 'edits outside the section do not bring it back');
  fs.writeFileSync(cm, fs.readFileSync(cm, 'utf8').replace('any .env files.', 'any .env files at all.'));
  p.hook('SessionStart', { source: 'startup', session_id: 's3' });
  assert.match(p.hook('Stop', { session_id: 's3' }).reason, /edited the Mnemos part/);
  assert.ok(p.types().includes('hand_edited'));
});

test('keep as is: kept findings do not count toward the weekly reminder', () => {
  const p = project();
  for (let i = 0; i < REMINDER_MIN; i++) fs.mkdirSync(p.abs(`area${i}`)); // or session start marks them stale
  backlog(p);
  const counted = p.findings().filter((f) => f.counts).map((f) => f.key);
  assert.ok(counted.length >= REMINDER_MIN);
  keep(p, ...counted.slice(REMINDER_MIN - 1)); // leaves 4
  p.advance(8);
  assert.equal(p.hook('SessionStart', { source: 'startup' })?.systemMessage, undefined, '4 left');
});

test('keep as is: the review skill keeps it apart from "skip" and "later"', () => {
  const s = skill('review');
  assert.match(s, /\| \*\*keep as is\*\* \(they say so\) \| `keep`/);
  assert.match(s, /not for "skip", "later"/);
});
