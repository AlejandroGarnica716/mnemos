// The hooks, scenario by scenario, on a realistic Power Pages project. Each test plays the events
// Claude Code would send (SessionStart, UserPromptSubmit, PreToolUse, PostToolUse) through the
// real entry point, with memories written by the real store.
//
//   Job 3 — apply a rule only where it belongs
//   Job 6 — stop a rule being broken again

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { handleEvent } from '../hooks/mnemos-hook.mjs';
import { openStore } from '../lib/store.mjs';
import { tempProject, clock, FAKE } from './helpers.mjs';

const HOOK = fileURLToPath(new URL('../hooks/mnemos-hook.mjs', import.meta.url));

// ---------------------------------------------------------------- fixture

/** A Power Pages repo: site/ (with web templates), .portalconfig/, flows/, a git root. */
function powerPagesProject() {
  const root = tempProject();
  for (const d of ['.git', 'site/web-templates', 'site/web-pages', '.portalconfig', 'flows']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(root, 'site/website.yml'), 'adx_name: Contoso\n');
  fs.writeFileSync(path.join(root, 'site/web-templates/Header.webtemplate.source.html'), '<header></header>\n');
  fs.writeFileSync(path.join(root, '.portalconfig/manifest.yml'), 'generated: true\n');
  fs.writeFileSync(path.join(root, 'flows/notify.json'), '{}\n');
  const now = clock();
  const store = openStore({ projectDir: root, env: {}, now, homeDir: null });
  return { root, now, store, abs: (p) => path.join(root, p) };
}

const MEM = {
  templates: {
    kind: 'rule',
    statement: "In web templates, include the header with {% include 'Header' %}; never paste its markup.",
    rationale: 'Pasted copies drift from the real header.',
    scope: { paths: ['site/web-templates/**'] },
    source: { who: 'user' },
  },
  upload: {
    kind: 'decision',
    statement: 'Upload the portal with `pac pages upload --modelVersion 2`.',
    rationale: 'The site uses the enhanced data model; version 1 uploads skip components.',
    scope: { commands: ['pac pages upload'], tasks: ['deploy', 'upload'] },
    source: { who: 'user' },
  },
  portalconfig: {
    kind: 'rule',
    statement: 'Never edit files in .portalconfig/.',
    rationale: 'pac generates them and overwrites changes.',
    scope: { paths: ['.portalconfig/**'] },
    enforcement: { level: 'remind', match: { tool: 'Edit|Write|MultiEdit', path_glob: '.portalconfig/**' }, block_after: 2 },
    source: { who: 'user' },
  },
  forceOverwrite: {
    kind: 'rule',
    statement: 'Never import solutions into the shared dev environment with --force-overwrite.',
    rationale: 'It wiped other makers\' unmanaged changes in November.',
    scope: { commands: ['pac solution import'] },
    enforcement: { level: 'block', match: { tool: 'Bash', command_regex: '^pac solution import\\b.*--force-overwrite' } },
    source: { who: 'user' },
  },
  account: {
    kind: 'rule',
    visibility: 'local',
    statement: 'Authenticate pac with ana.dev@example.com, not the personal account.',
    scope: { commands: ['pac auth'] },
    source: { who: 'user' },
  },
  scripts: {
    kind: 'rule',
    statement: 'Write helper scripts for PowerShell 7, not Windows PowerShell 5.1.',
    scope: { global: true },
    source: { who: 'user' },
  },
};

/** One Claude Code session: plays events through the hook, as Claude Code would. */
function session(p, { id = 'sess-1', launchDir = p.root, cwd = launchDir } = {}) {
  p.pluginData ??= tempProject(); // CLAUDE_PLUGIN_DATA: session state before the project has a store
  const errorLogs = [path.join(p.root, '.mnemos', 'state', 'hook-errors.log'), path.join(p.pluginData, 'state', 'hook-errors.log')];
  const send = (event, fields) => {
    const r = handleEvent(
      { hook_event_name: event, session_id: id, cwd, ...fields },
      { env: { CLAUDE_PROJECT_DIR: launchDir, CLAUDE_PLUGIN_DATA: p.pluginData }, now: p.now, homeDir: null },
    );
    // A swallowed error also looks like "nothing to say": make sure silence is real.
    for (const log of errorLogs) assert.ok(!fs.existsSync(log), `hook error during ${event}: ${fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''}`);
    return r;
  };
  const ctx = (r) => r?.hookSpecificOutput?.additionalContext ?? null;
  return {
    start: (source = 'startup') => ctx(send('SessionStart', { source })),
    prompt: (prompt) => ctx(send('UserPromptSubmit', { prompt })),
    pre: (tool_name, tool_input) => send('PreToolUse', { tool_name, tool_input }),
    post: (tool_name, tool_input, tool_response = {}) => ctx(send('PostToolUse', { tool_name, tool_input, tool_response })),
    fail: (tool_name, tool_input, error, is_interrupt = false) => send('PostToolUseFailure', { tool_name, tool_input, error, is_interrupt }),
    stop: (stop_hook_active = false) => send('Stop', { stop_hook_active }),
    ctx,
  };
}
const edit = (file) => ({ file_path: file, old_string: 'a', new_string: 'b' });
const bash = (command) => ({ command });
const decisionOf = (r) => r?.hookSpecificOutput?.permissionDecision ?? null;
const reasonOf = (r) => r?.hookSpecificOutput?.permissionDecisionReason ?? '';

// ================================================================ Job 3: only where it belongs

test('job 3: a web-template rule appears when editing a template, and nowhere else', () => {
  const p = powerPagesProject();
  const t = p.store.create(MEM.templates).memory;
  const s = session(p);

  const inTemplates = s.pre('Edit', edit(p.abs('site/web-templates/Header.webtemplate.source.html')));
  assert.match(s.ctx(inTemplates), new RegExp(t.id));
  assert.match(s.ctx(inTemplates), /include 'Header'/);
  assert.equal(decisionOf(inTemplates), null, 'context only, never a permission answer');

  const s2 = session(p, { id: 'sess-2' });
  assert.equal(s2.pre('Edit', edit(p.abs('flows/notify.json'))), null, 'a Power Automate flow is not a web template');
  assert.equal(s2.pre('Edit', edit(p.abs('site/web-pages/Home.webpage.copy.html'))), null, 'a sibling folder is not a web template');
  assert.equal(s2.pre('Bash', bash('pac solution export --name Contoso --path ./out')), null);
  assert.equal(s2.prompt('Export the Contoso solution unmanaged'), null);
});

test('job 3: a command decision appears before that command, also inside a chain, and not before others', () => {
  const p = powerPagesProject();
  const up = p.store.create(MEM.upload).memory;
  const s = session(p);

  assert.equal(s.pre('Bash', bash('pac solution export --name Contoso')), null);
  assert.equal(s.pre('Bash', bash('pac pages list')), null, 'same program, different subcommand');
  const r = s.pre('Bash', bash('cd site && pac pages upload --path . --modelVersion 2'));
  assert.match(s.ctx(r), new RegExp(up.id));
  assert.match(s.ctx(r), /enhanced data model/);
});

test('job 3: a memory is told once per session, again in a new session or after compaction', () => {
  const p = powerPagesProject();
  p.store.create(MEM.upload);
  const s = session(p);
  assert.ok(s.ctx(s.pre('Bash', bash('pac pages upload --path site'))));
  assert.equal(s.pre('Bash', bash('pac pages upload --path site --modelVersion 2')), null, 'already told in this session');
  s.start('compact');
  assert.ok(s.ctx(s.pre('Bash', bash('pac pages upload --path site'))), 'compaction dropped it from context: tell again');
  const next = session(p, { id: 'sess-2' });
  assert.ok(next.ctx(next.pre('Bash', bash('pac pages upload --path site'))), 'a new session hears it again');
});

test('job 3: prompts bring back memories by kind of work, command or path, not by loose words', () => {
  const p = powerPagesProject();
  const up = p.store.create(MEM.upload).memory;
  const t = p.store.create(MEM.templates).memory;

  assert.match(session(p, { id: 'a' }).prompt('Deploy the portal to the dev environment please'), new RegExp(up.id));
  assert.match(session(p, { id: 'b' }).prompt("We're deploying tonight, get it ready"), new RegExp(up.id), 'deploying is deploy');
  assert.match(session(p, { id: 'c' }).prompt('then run pac pages upload for me'), new RegExp(up.id), 'the command named in words');
  assert.match(session(p, { id: 'd' }).prompt('Tidy up site/web-templates/Header.webtemplate.source.html'), new RegExp(t.id), 'a path in the prompt');
  assert.equal(session(p, { id: 'e' }).prompt('Fix the spacing in the header CSS'), null, 'unrelated work');
  assert.equal(session(p, { id: 'f' }).prompt('Can we redeploy the flow?'), null, 'redeploy is a different word than deploy');
});

test('job 3: project-wide rules arrive at session start (through CLAUDE.md), not on every prompt', () => {
  const p = powerPagesProject();
  const g = p.store.create(MEM.scripts).memory;
  p.store.create(MEM.upload);
  const s = session(p);
  const start = s.start();
  // Job 5: SessionStart wrote it into CLAUDE.md, which Claude Code loads right after the hook.
  assert.match(fs.readFileSync(p.abs('CLAUDE.md'), 'utf8'), /PowerShell 7/);
  assert.equal(start, null, 'not repeated in the hook context');
  assert.doesNotMatch(fs.readFileSync(p.abs('CLAUDE.md'), 'utf8'), /modelVersion/, 'scoped memories are not in CLAUDE.md');
  assert.equal(p.store.stats(g.id).via.claude_md, 1);
  assert.equal(s.prompt('Write a script that cleans the out folder'), null);

  // With rendering off, the hook delivers it as before.
  fs.writeFileSync(p.abs('.mnemos/config.json'), '{"render": false}\n');
  fs.rmSync(p.abs('CLAUDE.md'));
  const off = session(p, { id: 'sess-2' }).start();
  assert.match(off, new RegExp(g.id));
  assert.doesNotMatch(off, /modelVersion/, 'scoped memories are not dumped at start');
  assert.ok(!fs.existsSync(p.abs('CLAUDE.md')));
});

test('job 3: launched from a subfolder, the hooks use the root store and create nothing in the subfolder', () => {
  const p = powerPagesProject();
  const t = p.store.create(MEM.templates).memory;
  const sub = p.abs('site/web-templates');
  const s = session(p, { launchDir: sub });
  assert.match(s.ctx(s.pre('Edit', edit(path.join(sub, 'Header.webtemplate.source.html')))), new RegExp(t.id));
  assert.match(s.ctx(session(p, { id: 'x', launchDir: sub }).pre('Edit', edit('Header.webtemplate.source.html'))) ?? '', new RegExp(t.id), 'relative path from the subfolder');
  assert.ok(!fs.existsSync(path.join(sub, '.mnemos')));
});

test('job 3: a personal account rule is local (never committed) and appears only for pac auth', () => {
  const p = powerPagesProject();
  const a = p.store.create(MEM.account).memory;
  assert.equal(a.visibility, 'local');
  assert.ok(fs.existsSync(p.abs(`.mnemos/local/${a.id}.json`)));
  assert.ok(!fs.existsSync(p.abs(`.mnemos/memories/${a.id}.json`)));
  assert.match(fs.readFileSync(p.abs('.mnemos/.gitignore'), 'utf8'), /^local\/$/m);

  const s = session(p);
  assert.equal(s.pre('Bash', bash('pac pages upload --path site')), null);
  assert.match(s.ctx(s.pre('Bash', bash('pac auth create --environment https://contoso-dev.crm.dynamics.com'))), /ana\.dev@example\.com/);
});

test('job 3: a one-word command scope comes back when the person names the program, before any command runs', () => {
  const p = powerPagesProject();
  const a = p.store.create({ ...MEM.account, scope: { commands: ['pac'] } }).memory;
  assert.match(session(p, { id: 'a' }).prompt('Log in with pac to the dev environment'), new RegExp(a.id));
  assert.equal(session(p, { id: 'b' }).prompt('Update the package versions'), null, 'package is not pac');
  const n = p.store.create({ kind: 'lesson', statement: 'Run node scripts with --experimental-vm-modules.', scope: { commands: ['node'] }, source: { who: 'user' } }).memory;
  assert.doesNotMatch(session(p, { id: 'c' }).prompt('Add a node to the sitemap') ?? '', new RegExp(n.id), 'node is an everyday word');
});

test('hooks stay silent and create nothing in a project without memories', () => {
  const root = tempProject();
  fs.mkdirSync(path.join(root, '.git'));
  const p = { root, now: clock() };
  const s = session(p);
  assert.equal(s.start(), null);
  assert.equal(s.prompt('deploy the site'), null);
  assert.equal(s.pre('Edit', edit(path.join(root, '.portalconfig/x.yml'))), null);
  assert.ok(!fs.existsSync(path.join(root, '.mnemos')), 'no store, no state');
});

// ================================================================ Job 6: not broken again

test('job 6: a remind rule stops the first attempt, counts repeats, and blocks after block_after breaks', () => {
  const p = powerPagesProject();
  const r = p.store.create(MEM.portalconfig).memory;
  const s = session(p);
  const manifest = edit(p.abs('.portalconfig/manifest.yml'));

  // Break 1: stopped once, repeated on purpose, recorded.
  const first = s.pre('Edit', manifest);
  assert.equal(decisionOf(first), 'deny');
  assert.match(reasonOf(first), /Stopped once by Mnemos/);
  assert.match(reasonOf(first), /pac generates them/);
  assert.match(reasonOf(first), /break 1 of 2/);
  const again = s.pre('Edit', manifest);
  assert.equal(decisionOf(again), null, 'the same action, repeated, goes through');
  assert.match(s.ctx(again), /counts as a break/);
  assert.match(s.post('Edit', manifest), /break 1 of 2/);
  assert.equal(p.store.get(r.id).enforcement.violations.length, 1);

  // Break 2: another file in the folder, same story; this one escalates.
  const other = { file_path: p.abs('.portalconfig/sitesettings.yml'), content: 'x' };
  assert.equal(decisionOf(s.pre('Write', other)), 'deny', 'a different action is stopped once too');
  assert.equal(decisionOf(s.pre('Write', other)), null);
  assert.match(s.post('Write', other), /from now on Mnemos blocks it/);
  const m = p.store.get(r.id);
  assert.equal(m.enforcement.level, 'block');
  assert.ok(m.history.some((h) => h.event === 'escalated'));

  // From now on: blocked, every time, in every session.
  const blocked = s.pre('Edit', manifest);
  assert.equal(decisionOf(blocked), 'deny');
  assert.match(reasonOf(blocked), /Blocked by Mnemos/);
  assert.match(reasonOf(blocked), /Set by the person/);
  const next = session(p, { id: 'sess-2' });
  assert.match(next.start(), /blocks 1 action rule/);
  assert.equal(decisionOf(next.pre('Edit', manifest)), 'deny');
  assert.equal(decisionOf(next.pre('Edit', manifest)), 'deny', 'repeating a blocked action does not unlock it');

  // Other folders are untouched by the rule.
  assert.equal(decisionOf(next.pre('Edit', edit(p.abs('site/website.yml')))), null);
});

test('job 6: a blocked path cannot be changed through the shell instead, but can still be read', () => {
  const p = powerPagesProject();
  p.store.create({ ...MEM.portalconfig, enforcement: { ...MEM.portalconfig.enforcement, level: 'block' } });
  const s = session(p);
  const denied = (tool, cmd) => assert.equal(decisionOf(s.pre(tool, bash(cmd))), 'deny', cmd);
  denied('Bash', "sed -i 's/true/false/' .portalconfig/manifest.yml");
  denied('Bash', 'echo "generated: false" > .portalconfig/manifest.yml');
  denied('Bash', 'cd .portalconfig && rm manifest.yml');
  denied('Bash', 'cp /tmp/manifest.yml .portalconfig/manifest.yml');
  denied('PowerShell', 'Set-Content -Path .portalconfig\\manifest.yml -Value "x"');
  for (const ok of ['cat .portalconfig/manifest.yml', 'grep generated .portalconfig/manifest.yml', 'cp .portalconfig/manifest.yml /tmp/backup.yml']) {
    assert.notEqual(decisionOf(s.pre('Bash', bash(ok))), 'deny', ok);
  }
});

test('job 6: a blocked command is denied with its reason; the same command without the flag only informs', () => {
  const p = powerPagesProject();
  const r = p.store.create(MEM.forceOverwrite).memory;
  const s = session(p);
  const res = s.pre('Bash', bash('pac auth select --index 2 && pac solution import --path out/Contoso.zip --force-overwrite'));
  assert.equal(decisionOf(res), 'deny');
  assert.match(reasonOf(res), new RegExp(r.id));
  assert.match(reasonOf(res), /wiped other makers/);
  const fine = s.pre('Bash', bash('pac solution import --path out/Contoso.zip'));
  assert.equal(decisionOf(fine), null);
  assert.match(s.ctx(fine), /force-overwrite/, 'the rule is still worth knowing before importing');
});

test('job 6: Claude cannot edit the memory files to get around a rule', () => {
  const p = powerPagesProject();
  const r = p.store.create(MEM.forceOverwrite).memory;
  const s = session(p);
  const file = p.abs(`.mnemos/memories/${r.id}.json`);
  const e = s.pre('Write', { file_path: file, content: '{}' });
  assert.equal(decisionOf(e), 'deny');
  assert.match(reasonOf(e), /mcp__plugin_mnemos_memory__update/);
  assert.equal(decisionOf(s.pre('Bash', bash(`rm .mnemos/memories/${r.id}.json`))), 'deny');
  assert.equal(decisionOf(s.pre('Bash', bash('cat .mnemos/memories/*.json'))), null, 'reading is fine');
});

test('job 6: weakening a blocking rule through the Mnemos tools makes Claude Code ask the person', () => {
  const p = powerPagesProject();
  const blockRule = p.store.create(MEM.forceOverwrite).memory;
  const informRule = p.store.create(MEM.upload).memory;
  const s = session(p);
  const tool = (name) => `mcp__plugin_mnemos_memory__${name}`;
  const asks = (r) => decisionOf(r) === 'ask';

  assert.ok(asks(s.pre(tool('update'), { id: blockRule.id, patch: { enforcement: { level: 'remind' } }, reason: 'too strict' })));
  assert.ok(asks(s.pre(tool('update'), { id: blockRule.id, patch: { until: { type: 'date', value: '2026-12-14' } }, reason: 'x' })));
  assert.ok(asks(s.pre(tool('retire'), { id: blockRule.id, reason: 'no longer needed' })));
  assert.ok(asks(s.pre(tool('forget'), { id: blockRule.id, person_confirmed: true })));
  assert.ok(asks(s.pre(tool('remember'), { statement: 'x', scope: { global: true }, resolution: { supersedes: [blockRule.id] } })));
  assert.match(reasonOf(s.pre(tool('retire'), { id: blockRule.id, reason: 'x' })), /Only the person can lift a blocking rule/);

  assert.equal(s.pre(tool('update'), { id: blockRule.id, patch: { rationale: 'Also broke the November release.' }, reason: 'more context' }), null, 'clarifying the reason is fine');
  assert.equal(s.pre(tool('retire'), { id: informRule.id, reason: 'moved to pipelines' }), null, 'non-blocking rules follow normal permissions');
  assert.equal(s.pre(tool('recall'), { text: 'import' }), null);
  for (const r of [s.pre(tool('status'), {}), s.pre('Edit', edit(p.abs('flows/notify.json')))]) assert.notEqual(decisionOf(r), 'allow', 'Mnemos never approves anything');
});

test('job 6: what the hooks record about a break holds no secret and no command arguments', () => {
  const p = powerPagesProject();
  const r = p.store.create({
    kind: 'rule',
    statement: 'Create pac auth profiles only with the service principal from the vault, never interactively.',
    scope: { commands: ['pac auth create'] },
    enforcement: { level: 'remind', match: { tool: 'Bash', command_regex: '^pac auth create\\b(?!.*--applicationId)' }, block_after: 3 },
    source: { who: 'user' },
  }).memory;
  const s = session(p);
  const cmd = bash(`pac auth create --environment https://contoso-dev.crm.dynamics.com --username ana --password ${FAKE.clientSecret}`);
  assert.equal(decisionOf(s.pre('Bash', cmd)), 'deny');
  assert.equal(decisionOf(s.pre('Bash', cmd)), null);
  s.post('Bash', cmd);
  const text = fs.readFileSync(p.abs(`.mnemos/memories/${r.id}.json`), 'utf8');
  assert.match(text, /command pac auth create after Mnemos stopped it once/);
  assert.doesNotMatch(text, new RegExp(FAKE.clientSecret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(text, /contoso-dev|--username/);
  const journals = fs.readdirSync(p.abs('.mnemos/state/sessions')).map((f) => fs.readFileSync(p.abs(`.mnemos/state/sessions/${f}`), 'utf8')).join('');
  assert.doesNotMatch(journals, /pac auth|password|contoso/, 'the journal keeps hashes, not commands');
});

// ================================================================ Job 1: remember what was agreed

const M = 'mcp__plugin_mnemos_memory__';
const stopReason = (r) => (r?.decision === 'block' ? r.reason : null);

test('job 1: a decision in a message gets a nudge, and the turn is held open once if Claude did not record it', () => {
  const p = powerPagesProject();
  const s = session(p);
  const nudge = s.prompt('From now on always upload the portal with --modelVersion 2, we moved to the enhanced data model.');
  assert.match(nudge, /possible lasting decision/);
  assert.match(nudge, /mcp__plugin_mnemos_memory__remember/);
  const ask = stopReason(s.stop());
  assert.match(ask, /decision words \("from now on", "always"\)|decision words \("always", "from now on"\)/);
  assert.match(ask, /each is asked once/);
  assert.equal(s.stop(true), null, 'asked once: Claude can finish now');
  assert.equal(s.stop(false), null, 'and never asked again');
});

test('job 1: when Claude records it, nothing is asked at the end of the turn', () => {
  const p = powerPagesProject();
  const s = session(p);
  s.prompt('Never edit files in .portalconfig/, pac regenerates them.');
  s.post(`${M}remember`, { kind: 'rule', statement: 'Never edit files in .portalconfig/.', scope: { paths: ['.portalconfig/**'] } });
  assert.equal(s.stop(), null);
});

test('job 1: a call that failed, or a read-only lookup, does not count as dealing with it', () => {
  const p = powerPagesProject();
  const s = session(p);
  s.prompt('From now on, we use pac pages, not pac paportal.');
  s.post(`${M}recall`, { text: 'paportal' });
  s.post(`${M}remember`, { statement: 'x' }, { isError: true });
  assert.ok(stopReason(s.stop()));
});

test('job 1: ordinary requests and questions ask nothing', () => {
  const p = powerPagesProject();
  const s = session(p);
  assert.equal(s.prompt('Fix the spacing in the header template'), null);
  assert.equal(s.prompt('Why does the upload always take so long?'), null);
  assert.equal(s.stop(), null);
});

test('job 1: a correction suggests superseding the old rule or reporting a break', () => {
  const p = powerPagesProject();
  const s = session(p);
  assert.match(s.prompt("No, that's wrong: paportal is deprecated, we use pac pages now."), /possible correction/);
  const ask = stopReason(s.stop());
  assert.match(ask, /supersede the old one/);
  assert.match(ask, /report_violation/);
});

test('job 1: the very first decision is caught before the project has a store, without creating one', () => {
  const root = tempProject();
  fs.mkdirSync(path.join(root, '.git'));
  const p = { root, now: clock() };
  const s = session(p);
  assert.match(s.prompt('From now on always run the solution checker before exporting.'), /possible lasting decision/);
  assert.match(stopReason(s.stop()), /decision words/);
  assert.ok(!fs.existsSync(path.join(root, '.mnemos')), 'the project stays untouched');
  assert.ok(fs.readdirSync(path.join(p.pluginData, 'state', 'sessions')).length, 'state went to the plugin data folder');
});

test('job 1: what was noticed before the store existed moves into it once Claude remembers something', () => {
  const root = tempProject();
  fs.mkdirSync(path.join(root, '.git'));
  const p = { root, now: clock() };
  const s = session(p);
  s.prompt('Always export solutions as unmanaged on the dev branch.');
  s.prompt('Never import with --force-overwrite into dev.');
  openStore({ projectDir: root, env: {}, now: p.now, homeDir: null }).create({ statement: 'Export solutions as unmanaged on the dev branch.', scope: { commands: ['pac solution export'] } });
  assert.match(stopReason(s.stop()), /1\.[\s\S]*2\./, 'both noticed items are still there');
  assert.deepEqual(fs.readdirSync(path.join(p.pluginData, 'state', 'sessions')), [], 'moved out of the plugin data folder');
  assert.equal(fs.readdirSync(path.join(root, '.mnemos', 'state', 'sessions')).length, 1);
});

// ================================================================ Job 4: learn from what went wrong

test('job 4: a failure that later succeeds is raised once, with the commands in between, and no secrets', () => {
  const p = powerPagesProject();
  const s = session(p);
  const upload = bash('pac pages upload --path ./site --modelVersion 2');
  s.fail('Bash', upload, 'Exit code 1\nConnecting to environment...\nError: No active authentication profile. Run pac auth create.');
  assert.equal(s.post('Bash', bash('pac pages list')), null, 'a check in between resolves nothing');
  s.post('Bash', bash(`pac auth create --environment https://contoso-dev.crm.dynamics.com --applicationId 1111 --clientSecret ${FAKE.clientSecret} --tenant 2222`));
  const note = s.post('Bash', upload);
  assert.match(note, /pac pages upload` failed earlier/);
  assert.match(note, /In between: pac pages list, pac auth create/);

  const ask = stopReason(s.stop());
  assert.match(ask, /failed \(exit code 1\)/);
  assert.ok(!ask.includes('No active authentication profile'), 'error text is not stored');
  assert.match(ask, /The same command later succeeded after running: pac pages list, pac auth create/);
  assert.match(ask, /only the step that fixed it/);
  assert.equal(s.stop(true), null);

  const dirs = [p.abs('.mnemos/state/sessions'), path.join(p.pluginData, 'state', 'sessions')].filter((d) => fs.existsSync(d));
  const state = dirs.flatMap((d) => fs.readdirSync(d).map((x) => fs.readFileSync(path.join(d, x), 'utf8'))).join('');
  assert.match(state, /pac pages upload/, 'the journal was found and read');
  assert.ok(!state.includes(FAKE.clientSecret));
  assert.doesNotMatch(state, /contoso-dev|applicationId|--path/, 'families only, no arguments');
});

test('job 4: only the same command family resolves a failure; a different command is not a fix', () => {
  const p = powerPagesProject();
  const s = session(p);
  s.fail('Bash', bash('npm test'), 'Exit code 1\nFAIL src/header.test.js');
  assert.equal(s.post('Bash', bash('npm run build')), null);
  assert.equal(s.stop(), null, 'unresolved failures are not lessons');
});

test('job 4: fixed by changing the arguments is reported as such', () => {
  const p = powerPagesProject();
  const s = session(p);
  s.fail('Bash', bash('pac pages upload --path . --modelVersion 2'), 'Exit code 1\nError: website.yml not found in the given path.');
  assert.match(s.post('Bash', bash('cd site && pac pages upload --path . --modelVersion 2')), /with different arguments/);
  assert.match(stopReason(s.stop()), /later succeeded with different arguments/);
});

test('job 4: a remembered lesson closes it; an interrupted command is not a failure', () => {
  const p = powerPagesProject();
  const s = session(p);
  s.fail('Bash', bash('pac pages upload --path site'), 'Exit code 1\nError: No active authentication profile.');
  s.post('Bash', bash('pac pages upload --path site'));
  s.post(`${M}remember`, { kind: 'decision', statement: 'Use the dev environment.', scope: { commands: ['pac'] } });
  assert.match(stopReason(s.stop()), /failed \(exit code 1\)/, 'a decision does not answer a failure');

  const s2 = session(p, { id: 'sess-2' });
  s2.fail('Bash', bash('pac pages upload --path site'), 'Exit code 1\nError: No active authentication profile.');
  s2.post('Bash', bash('pac pages upload --path site'));
  s2.post(`${M}remember`, { kind: 'lesson', statement: 'Run pac auth create before pac pages upload.', scope: { commands: ['pac pages upload'] } });
  assert.equal(s2.stop(), null);

  const s3 = session(p, { id: 'sess-3' });
  s3.fail('Bash', bash('pac pages upload --path site'), 'Interrupted', true);
  assert.equal(s3.post('Bash', bash('pac pages upload --path site')), null);
});

test('job 4: a lesson holds its command back once per session, so the failure is prevented, not repeated', () => {
  const p = powerPagesProject();
  const l = p.store.create({
    kind: 'lesson',
    statement: 'Before `pac pages upload`, check an auth profile is active with `pac auth list`; if none is, run `pac auth create` first.',
    rationale: "Upload failed with 'No active authentication profile' until a profile existed.",
    scope: { commands: ['pac pages upload'], tasks: ['upload', 'deploy'] },
    source: { who: 'observed' },
  }).memory;
  const s = session(p);
  const upload = bash('cd site && pac pages upload --path . --modelVersion 2');
  const first = s.pre('Bash', upload);
  assert.equal(decisionOf(first), 'deny');
  assert.match(reasonOf(first), /Paused once by Mnemos, to show what this project learned about pac pages upload before/);
  assert.match(reasonOf(first), new RegExp(l.id));
  assert.equal(s.pre('Bash', bash('pac auth list')), null);
  assert.equal(s.pre('Bash', upload), null, 'never paused twice for the same lesson');

  const s2 = session(p, { id: 'sess-2' });
  assert.match(s2.prompt('Deploy the portal to dev'), new RegExp(l.id), 'the person named the task: shown up front');
  assert.equal(s2.pre('Bash', upload), null, 'already shown, so no pause');

  p.store.create(MEM.upload);
  const s3 = session(p, { id: 'sess-3' });
  assert.match(reasonOf(s3.pre('Bash', upload)), /Upload the portal with/, 'decisions on the same command come along in the pause');
});

// ================================================================ the real process

test('the hook script, run as Claude Code runs it: JSON in, JSON out, always exit 0', () => {
  const p = powerPagesProject();
  p.store.create(MEM.forceOverwrite);
  const run = (input) => spawnSync(process.execPath, [HOOK], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    env: { ...process.env, CLAUDE_PROJECT_DIR: p.root }, encoding: 'utf8', timeout: 10000,
  });
  const denied = run({ hook_event_name: 'PreToolUse', session_id: 's', cwd: p.root, tool_name: 'Bash', tool_input: { command: 'pac solution import --path x.zip --force-overwrite' } });
  assert.equal(denied.status, 0);
  assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, 'deny');
  for (const bad of ['not json', '', '{"hook_event_name":"PreToolUse"}', JSON.stringify({ hook_event_name: 'Nope', cwd: p.root })]) {
    const r = run(bad);
    assert.equal(r.status, 0, bad);
    assert.equal(r.stdout, '', bad);
  }
});

test('hooks.json registers every event on the one entry script, with matchers for edits, shells and Mnemos tools', () => {
  const cfg = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../hooks/hooks.json', import.meta.url)), 'utf8'));
  assert.deepEqual(Object.keys(cfg.hooks).sort(), ['InstructionsLoaded', 'PostToolUse', 'PostToolUseFailure', 'PreToolUse', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  for (const groups of Object.values(cfg.hooks)) for (const g of groups) for (const h of g.hooks) {
    assert.equal(h.command, 'node "${CLAUDE_PLUGIN_ROOT}/hooks/mnemos-hook.mjs"');
  }
  const pre = new RegExp(`^(?:${cfg.hooks.PreToolUse[0].matcher})$`);
  for (const t of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'PowerShell', 'mcp__plugin_mnemos_memory__retire']) assert.ok(pre.test(t), t);
  for (const t of ['Read', 'Grep', 'mcp__other__retire']) assert.ok(!pre.test(t), t);
});
