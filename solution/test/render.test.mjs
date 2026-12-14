// Job 5 — keep the instructions clean. Scenarios on a Power Pages project: memories saved through
// the real tools, events played through the real hook, files checked on disk.
//
//   Mnemos decides where a memory goes (scope, state, visibility); Claude decides what it means.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { callTool } from '../mcp/tools.mjs';
import { handleEvent } from '../hooks/mnemos-hook.mjs';
import { openStore } from '../lib/store.mjs';
import { planInstructions, parseBlock, readRendered, MAX_CLAUDE_MD_RULES } from '../lib/render.mjs';
import { staleInstructions, referencesIn } from '../lib/instructions.mjs';
import { projectProbe } from '../lib/lifecycle.mjs';
import { tempProject, clock } from './helpers.mjs';

// ---------------------------------------------------------------- fixture

const HAND_WRITTEN = [
  '# Contoso portal',
  '',
  'Work in small commits. Branch from `main` as `feature/<name>`; pages render as `text/html`.',
  '',
  '<work-log>',
  'Keep a work log in `.worklog/`. Never edit earlier entries.',
  '</work-log>',
  '',
].join('\n');

function project({ claudeMd = HAND_WRITTEN } = {}) {
  const root = tempProject();
  for (const d of ['.git', '.worklog', 'site/web-templates', 'site/web-pages', '.portalconfig', 'flows', 'scripts']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(root, 'site/website.yml'), 'adx_name: Contoso\n');
  fs.writeFileSync(path.join(root, 'site/web-templates/Header.webtemplate.source.html'), '<header></header>\n');
  fs.writeFileSync(path.join(root, '.portalconfig/manifest.yml'), 'generated: true\n');
  fs.writeFileSync(path.join(root, 'scripts/deploy.ps1'), 'pac pages upload\n');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { build: 'vite build', 'deploy:dev': 'pwsh scripts/deploy.ps1' } }));
  if (claudeMd != null) fs.writeFileSync(path.join(root, 'CLAUDE.md'), claudeMd);
  const now = clock();
  const pluginData = tempProject();
  const env = { CLAUDE_PROJECT_DIR: root, CLAUDE_PLUGIN_DATA: pluginData };
  const ctx = { env, now, gitAuthor: () => 'Ana', homeDir: null };
  const text = (r) => r.content.map((c) => c.text).join('\n');
  const call = (name, args) => { const r = callTool(name, args, ctx); return { ...r, text: text(r) }; };
  const idOf = (r) => r.text.match(/mn_\d{8}_[0-9a-f]{6}/)[0];
  const abs = (p) => path.join(root, p);
  const read = (p) => fs.readFileSync(abs(p), 'utf8');
  const store = () => openStore({ projectDir: root, env, now, homeDir: null });
  const session = (id = 'sess-1') => {
    const send = (event, fields) => {
      const r = handleEvent({ hook_event_name: event, session_id: id, cwd: root, ...fields }, { env, now, homeDir: null });
      for (const log of [abs('.mnemos/state/hook-errors.log'), path.join(pluginData, 'state', 'hook-errors.log')]) {
        assert.ok(!fs.existsSync(log), `hook error during ${event}: ${fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''}`);
      }
      return r;
    };
    const ctxOf = (r) => r?.hookSpecificOutput?.additionalContext ?? null;
    return {
      start: (source = 'startup') => ctxOf(send('SessionStart', { source })),
      prompt: (prompt) => ctxOf(send('UserPromptSubmit', { prompt })),
      pre: (tool_name, tool_input) => send('PreToolUse', { tool_name, tool_input }),
      post: (tool_name, tool_input) => ctxOf(send('PostToolUse', { tool_name, tool_input, tool_response: {} })),
      loaded: (file, load_reason = 'path_glob_match') => send('InstructionsLoaded', { file_path: abs(file), load_reason, memory_type: 'Project' }),
      stop: () => send('Stop', { stop_hook_active: false }),
      ctxOf,
    };
  };
  return { root, call, idOf, abs, read, store, session };
}

const MEM = {
  scripts: { kind: 'rule', statement: 'Write helper scripts for PowerShell 7, not Windows PowerShell 5.1.', rationale: 'The build agents only have pwsh.', scope: { global: true }, source: { who: 'user' } },
  templates: { kind: 'rule', statement: "In web templates, include the header with {% include 'Header' %}; never paste its markup.", rationale: 'Pasted copies drift from the real header.', scope: { paths: ['site/web-templates/**'] }, source: { who: 'user' } },
  upload: { kind: 'decision', statement: 'Upload the portal with `pac pages upload --modelVersion 2`.', rationale: 'The site uses the enhanced data model.', scope: { commands: ['pac pages upload'], tasks: ['deploy'] }, source: { who: 'user' } },
  portalconfig: { kind: 'rule', statement: 'Never edit files in .portalconfig/.', rationale: 'pac generates them and overwrites changes.', scope: { paths: ['.portalconfig/**'] }, enforcement: { level: 'remind', match: { tool: 'Edit|Write|MultiEdit', path_glob: '.portalconfig/**' }, block_after: 2 }, source: { who: 'user' } },
  account: { kind: 'rule', visibility: 'local', statement: 'Use the person\'s own dev environment for experiments.', scope: { global: true }, source: { who: 'user' } },
};

const outsideBlock = (text) => { const b = parseBlock(text); return b ? text.slice(0, b.start) + text.slice(b.end) : text; };
const edit = (file, old_string = 'a') => ({ file_path: file, old_string, new_string: 'b' });
const decisionOf = (r) => r?.hookSpecificOutput?.permissionDecision ?? null;
const reasonOf = (r) => r?.hookSpecificOutput?.permissionDecisionReason ?? '';

// ================================================================ where each memory goes

test('job 5: each memory lands where its scope says: CLAUDE.md, a rules file for its folder, or the hooks', () => {
  const p = project();
  const g = p.idOf(p.call('remember', MEM.scripts));
  const t = p.idOf(p.call('remember', MEM.templates));
  const u = p.idOf(p.call('remember', MEM.upload));
  const l = p.idOf(p.call('remember', MEM.account));

  const claudeMd = p.read('CLAUDE.md');
  assert.match(claudeMd, /<!-- mnemos:start sha=[0-9a-f]+ -->/);
  assert.match(claudeMd, /- Write helper scripts for PowerShell 7, not Windows PowerShell 5\.1\. Why: The build agents only have pwsh\./);
  assert.doesNotMatch(claudeMd, /include 'Header'|modelVersion/, 'only project-wide rules in CLAUDE.md');
  assert.doesNotMatch(claudeMd, /own dev environment/, 'a local (personal) memory is never written to a shared file');

  const rule = p.read('.claude/rules/mnemos/site-web-templates.md');
  assert.match(rule, /^---\npaths:\n {2}- "site\/web-templates\/\*\*"\n---\n/, 'paths frontmatter first, as Claude Code expects');
  assert.match(rule, /include 'Header'/);
  assert.match(rule, new RegExp(`ids: ${t}`));
  assert.deepEqual(fs.readdirSync(p.abs('.claude/rules/mnemos')), ['site-web-templates.md'], 'command-scoped memories get no file');

  const plan = planInstructions(p.store().list({ status: 'active' }).memories);
  assert.deepEqual(plan.claudeMd.map((m) => m.id), [g]);
  assert.deepEqual(plan.hooksOnly.map((m) => m.id).sort(), [l, u].sort());
});

test('job 5: the person\'s own text in CLAUDE.md is never changed, and nothing is rewritten when nothing changed', () => {
  const crlf = HAND_WRITTEN.replace(/\n/g, '\r\n');
  const p = project({ claudeMd: crlf });
  p.call('remember', MEM.scripts);
  const after = p.read('CLAUDE.md');
  assert.equal(outsideBlock(after).replace(/\s+$/, ''), crlf.replace(/\s+$/, ''), 'the work-log section and everything else are untouched');
  assert.ok(after.includes('\r\n<!-- mnemos:end -->'), 'the file\'s CRLF line endings are kept');

  const mtime = fs.statSync(p.abs('CLAUDE.md')).mtimeMs;
  const r = p.call('render', {});
  assert.match(r.text, /already up to date/);
  assert.equal(fs.statSync(p.abs('CLAUDE.md')).mtimeMs, mtime, 'no rewrite, no git noise');
});

test('job 5: no CLAUDE.md yet -> one is created holding only the section; the last rule gone -> the section goes too', () => {
  const p = project({ claudeMd: null });
  const g = p.idOf(p.call('remember', MEM.scripts));
  assert.match(p.read('CLAUDE.md'), /^<!-- mnemos:start/);
  p.call('retire', { id: g, reason: 'the agents have both now' });
  assert.ok(!fs.existsSync(p.abs('CLAUDE.md')), 'the file only ever held the Mnemos section');

  const q = project();
  const g2 = q.idOf(q.call('remember', MEM.scripts));
  q.call('retire', { id: g2, reason: 'no longer needed' });
  assert.equal(q.read('CLAUDE.md').replace(/\s+$/, ''), HAND_WRITTEN.replace(/\s+$/, ''), 'back to exactly the person\'s text');
});

test('job 5: a correction replaces the old line instead of adding a contradicting one', () => {
  const p = project();
  const old = p.idOf(p.call('remember', { kind: 'decision', statement: 'Upload the portal with `pac paportal upload` from the repo root.', scope: { global: true }, source: { who: 'user' } }));
  const first = p.call('remember', { kind: 'decision', statement: 'Upload the portal with `pac pages upload` from the repo root; paportal is deprecated.', scope: { global: true }, source: { who: 'user' } });
  assert.match(first.text, /needs_decision/, 'the store finds the overlap; Claude decides what it means');
  assert.match(first.text, new RegExp(old));
  const r = p.call('remember', { kind: 'decision', statement: 'Upload the portal with `pac pages upload` from the repo root; paportal is deprecated.', scope: { global: true }, source: { who: 'user' }, resolution: { supersedes: [old] } });
  assert.match(r.text, /Instruction files updated: CLAUDE\.md/);
  const md = p.read('CLAUDE.md');
  assert.doesNotMatch(md, /paportal upload/, 'the old rule is gone from the file');
  assert.equal((md.match(/Upload the portal/g) || []).length, 1, 'one rule, not two that contradict');
  assert.equal((md.match(/mnemos:start/g) || []).length, 1, 'one section, never appended');
});

test('job 5: state changes follow: expired and stale memories leave the files, a rule that starts blocking says so', () => {
  const p = project();
  const pc = p.idOf(p.call('remember', MEM.portalconfig));
  p.call('remember', { kind: 'rule', statement: 'Keep the old header in web pages until the redesign lands.', scope: { paths: ['site/web-pages/**'] }, until: { type: 'file_exists', value: 'site/redesign.flag' }, source: { who: 'user' } });
  assert.match(p.read('.claude/rules/mnemos/portalconfig.md'), /Mnemos stops the first attempt/);
  assert.ok(fs.existsSync(p.abs('.claude/rules/mnemos/site-web-pages.md')));

  // The end condition is met during a session: the hook expires the memory and rewrites the files.
  const s = p.session();
  s.start();
  fs.writeFileSync(p.abs('site/redesign.flag'), 'on\n');
  assert.match(s.post('Bash', { command: 'git merge feature/redesign' }) ?? '', /Expired/);
  assert.ok(!fs.existsSync(p.abs('.claude/rules/mnemos/site-web-pages.md')), 'an expired memory\'s file is removed');

  // Broken twice -> it blocks, and the rendered line says so.
  const cfg = p.abs('.portalconfig/manifest.yml');
  for (let i = 0; i < 2; i++) { s.pre('Edit', edit(cfg)); s.pre('Edit', edit(cfg)); s.post('Edit', edit(cfg)); }
  assert.equal(p.store().get(pc).enforcement.level, 'block');
  assert.match(p.read('.claude/rules/mnemos/portalconfig.md'), /Mnemos blocks this/);
});

// ================================================================ hand edits

test('job 5: a hand edit in the Mnemos section is kept, turned into memories by Claude, then rewritten', () => {
  const p = project();
  const g = p.idOf(p.call('remember', MEM.scripts));
  const md = p.read('CLAUDE.md');
  fs.writeFileSync(p.abs('CLAUDE.md'), md.replace('<!-- mnemos:end -->', '- Run `npm run build` before every upload.\n<!-- mnemos:end -->'));

  // A later change doesn't overwrite the person's edit.
  const r = p.call('remember', MEM.templates);
  assert.match(r.text, /CLAUDE\.md: the Mnemos part was edited by hand, so Mnemos kept it/);
  assert.match(p.read('CLAUDE.md'), /npm run build/, 'their line survives');

  // Next session: Claude is asked once, at the end of the turn, with what changed.
  const s = p.session();
  s.start();
  const stop = s.stop();
  assert.equal(stop.decision, 'block');
  assert.match(stop.reason, /edited the Mnemos part of CLAUDE\.md by hand/);
  assert.match(stop.reason, /1 line\(s\) that no memory says/);
  assert.equal(p.session().stop(), null, 'another session file: asked in its own session only');

  // Claude records the edit as a memory, then lets Mnemos rewrite the file.
  const b = p.idOf(p.call('remember', { kind: 'rule', statement: 'Run `npm run build` before every upload.', scope: { global: true }, source: { who: 'user' } }));
  const done = p.call('render', { accept_hand_edits: true });
  assert.match(done.text, /CLAUDE\.md section: 2 project-wide rule\(s\)/);
  s.post('mcp__plugin_mnemos_memory__render', { accept_hand_edits: true });
  const after = p.read('CLAUDE.md');
  assert.equal(parseBlock(after).handEdited, false);
  assert.match(after, new RegExp(`ids: .*${g}`));
  assert.match(after, new RegExp(b));
  assert.equal((after.match(/npm run build/g) || []).length, 1);
});

test('job 5: hand edits to a rules file are kept too; a file of the person\'s own in that folder is never touched', () => {
  const p = project();
  const t = p.idOf(p.call('remember', MEM.templates));
  const f = '.claude/rules/mnemos/site-web-templates.md';
  fs.writeFileSync(p.abs(f), p.read(f).replace('never paste its markup.', 'never paste its markup (even for the footer).'));
  fs.writeFileSync(p.abs('.claude/rules/mnemos/mine.md'), '# My own notes\n- keep this\n');

  const r = p.call('update', { id: t, patch: { rationale: 'Pasted copies drift.' }, reason: 'shorter' });
  assert.match(r.text, /site-web-templates\.md: the Mnemos part was edited by hand/);
  assert.match(p.read(f), /even for the footer/);
  assert.equal(readRendered(p.root).rules.find((x) => x.file === f).handEdited, true);

  // While edited, the hooks deliver the memory themselves (the file may no longer say it).
  const s = p.session();
  assert.match(s.ctxOf(s.pre('Edit', edit(p.abs('site/web-templates/Header.webtemplate.source.html')))) ?? '', new RegExp(t));

  p.call('retire', { id: t, reason: 'moved to a shared include' });
  p.call('render', { accept_hand_edits: true });
  assert.ok(!fs.existsSync(p.abs(f)), 'the obsolete generated file goes once the edit was dealt with');
  assert.equal(p.read('.claude/rules/mnemos/mine.md'), '# My own notes\n- keep this\n');
});

test('job 5: Claude cannot edit the generated parts directly; the person\'s part of CLAUDE.md stays editable', () => {
  const p = project();
  p.call('remember', MEM.scripts);
  p.call('remember', MEM.templates);
  const s = p.session();
  const cm = p.abs('CLAUDE.md');

  const inBlock = s.pre('Edit', edit(cm, 'Write helper scripts for PowerShell 7'));
  assert.equal(decisionOf(inBlock), 'deny');
  assert.match(reasonOf(inBlock), /generated by Mnemos.*remember/s);
  assert.equal(s.pre('Edit', edit(cm, 'Work in small commits.')), null, 'outside the markers: the person\'s text');
  assert.equal(decisionOf(s.pre('Write', { file_path: cm, content: '# new\n' })), 'deny', 'a Write that drops the section');
  assert.equal(s.pre('Write', { file_path: cm, content: p.read('CLAUDE.md').replace('Work in small commits.', 'Work in tiny commits.') }), null, 'a Write that keeps the section as it is');
  assert.equal(decisionOf(s.pre('Edit', edit(p.abs('.claude/rules/mnemos/site-web-templates.md')))), 'deny');
  assert.equal(decisionOf(s.pre('Bash', { command: 'echo "- more" >> .claude/rules/mnemos/site-web-templates.md' })), 'deny');
});

// ================================================================ said once, not twice

test('job 5: what a file carries natively is not repeated by the hooks; enforcement still applies', () => {
  const p = project();
  const g = p.idOf(p.call('remember', MEM.scripts));
  const t = p.idOf(p.call('remember', MEM.templates));
  const pc = p.idOf(p.call('remember', MEM.portalconfig));
  const u = p.idOf(p.call('remember', MEM.upload));
  const s = p.session();

  const start = s.start();
  assert.ok(!start || !start.includes(g), 'the project-wide rule is in CLAUDE.md, not repeated');
  assert.equal(p.store().stats(g).via.claude_md, 1);

  assert.equal(s.prompt('Tidy up site/web-templates/Header.webtemplate.source.html'), null, 'Claude Code loads the rules file when the template is read');
  assert.equal(s.pre('Edit', edit(p.abs('site/web-templates/Header.webtemplate.source.html'))), null);
  s.loaded('.claude/rules/mnemos/site-web-templates.md');
  assert.equal(p.store().stats(t).via.rules_file, 1, 'InstructionsLoaded counts it as delivered');

  // A shell write has no native load: the hooks still bring the rule.
  const s2 = p.session('sess-2');
  assert.match(s2.ctxOf(s2.pre('Bash', { command: 'echo x > site/web-templates/Footer.html' })) ?? '', new RegExp(t));

  // Rules files don't stop enforcement.
  assert.equal(decisionOf(s.pre('Edit', edit(p.abs('.portalconfig/manifest.yml')))), 'deny');
  assert.match(reasonOf(s.pre('Edit', edit(p.abs('.portalconfig/manifest.yml')))) ?? '', /^$/, 'second identical attempt goes through (stop once)');
  assert.ok(pc);
  // Commands and tasks have no native file: the hooks keep delivering them.
  assert.match(s.prompt('Deploy the portal tonight') ?? '', new RegExp(u));
});

test('job 5: over the CLAUDE.md budget, the rest stays with the hooks and Claude is asked to narrow scopes', () => {
  const p = project();
  const ids = [];
  for (let i = 0; i < MAX_CLAUDE_MD_RULES + 2; i++) {
    ids.push(p.idOf(p.call('remember', { kind: 'rule', statement: `Project convention number ${i}: ${['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima', 'mike', 'november', 'oscar', 'papa', 'quebec'][i]} style.`, scope: { global: true }, source: { who: 'user' }, resolution: { force_new: true } })));
  }
  const md = p.read('CLAUDE.md');
  assert.equal((parseBlock(md).inner.match(/^- /gm) || []).length, MAX_CLAUDE_MD_RULES);
  const s = p.session();
  const start = s.start();
  assert.equal((start.match(/^- rule /gm) || []).length, 2, 'the two that did not fit arrive at session start');
  assert.match(s.stop().reason, /don't fit the 15-line Mnemos section/);
});

// ================================================================ the person's own instructions

test('job 5: hand-written lines pointing at something gone are flagged once; branch names and MIME types are not', () => {
  const p = project({
    claudeMd: `${HAND_WRITTEN}\nDeploy with \`npm run deploy:legacy\` or \`scripts/upload-old.ps1\`.\nStyles live in \`site/web-templates/\`. See [the guide](docs/deploy.md).\n`,
  });
  fs.mkdirSync(p.abs('.claude/rules'), { recursive: true });
  fs.writeFileSync(p.abs('.claude/rules/flows.md'), '---\npaths: ["flows/**"]\n---\n- Flow definitions are exported with `pac solution export`; see @flows/README.md\n');
  p.call('remember', MEM.scripts);

  const found = staleInstructions(p.root, { probe: projectProbe(p.root) });
  assert.deepEqual(found.map((f) => `${f.file}:${f.line}`), ['CLAUDE.md:9', 'CLAUDE.md:10', '.claude/rules/flows.md:4']);
  assert.deepEqual(found[0].missing, ['package.json has no script "deploy:legacy"', '`scripts/upload-old.ps1` no longer exists']);
  assert.deepEqual(found[1].missing, ['`docs/deploy.md` no longer exists'], 'the existing folder is fine');
  assert.deepEqual(found[2].missing, ['`.claude/rules/flows/README.md` no longer exists'], 'an @import is relative to its own file, as in Claude Code');

  const s = p.session();
  s.start();
  const stop = s.stop().reason;
  assert.match(stop, /hand-written instruction in CLAUDE\.md \(line 9\)/);
  assert.match(stop, /never edits the person's own instructions/);
  assert.match(stop, /Change their file only if they agree/);
  const s2 = p.session('sess-2');
  s2.start();
  assert.equal(s2.stop(), null, 'raised once on this machine, not every session');
  assert.match(p.read('CLAUDE.md'), /npm run deploy:legacy/, 'never edited by Mnemos');
});

test('job 5: references are read carefully: code paths, not branch names, URLs or placeholders', () => {
  const kinds = (line) => referencesIn(line).map((r) => `${r.type}:${r.value}`);
  assert.deepEqual(kinds('Run `npm run build` then `pnpm run test:e2e`'), ['npm_script:build', 'npm_script:test:e2e']);
  assert.deepEqual(kinds('See [docs](docs/a.md#top) and [site](https://x.dev/a/b)'), ['path:docs/a.md', 'path:https://x.dev/a/b']);
  const p = project({ claudeMd: 'Use `feature/<name>`, `text/html`, `https://contoso.com/a/b`, `~/notes/x.md`, `$HOME/a/b.txt`, `@types/node`.\n' });
  assert.deepEqual(staleInstructions(p.root, { probe: projectProbe(p.root) }), []);
});

test('job 5: saving a memory shows the person\'s lines on the same subject; Claude judges, Mnemos never edits them', () => {
  const p = project({ claudeMd: `${HAND_WRITTEN}\n- Upload the portal with pac paportal upload after building.\n` });
  const r = p.call('remember', { kind: 'decision', statement: 'Upload the portal with `pac pages upload --modelVersion 2` after building.', scope: { commands: ['pac pages upload'] }, source: { who: 'user' } });
  assert.match(r.text, /Hand-written instructions on a similar subject/);
  assert.match(r.text, /CLAUDE\.md:9 "- Upload the portal with pac paportal upload after building\."/);
  assert.match(r.text, /Never edit their own instructions without their agreement/);
  assert.match(p.read('CLAUDE.md'), /paportal/, 'still there: only the person decides');
  const unrelated = p.call('remember', { kind: 'rule', statement: 'Name flows with the prefix CT-.', scope: { paths: ['flows/**'] }, source: { who: 'user' } });
  assert.doesNotMatch(unrelated.text, /Hand-written instructions/);
});

test('a rule saved without a reason keeps none: "not given", Claude is told to ask the person, files show no Why', () => {
  const p = project();
  const r = p.call('remember', { kind: 'rule', statement: 'Use the Contoso brand colours from site/web-files/brand.css.', scope: { global: true }, source: { who: 'user' } });
  assert.match(r.text, /why: not given/);
  assert.match(r.text, /ask the person in one short question why/);
  assert.match(r.text, /Don't fill it in yourself/);
  assert.doesNotMatch(p.read('CLAUDE.md'), /brand\.css\. Why:/, 'no invented or placeholder reason in the instructions');
  const withWhy = p.call('remember', { kind: 'rule', statement: 'Name flows with the prefix CT-.', rationale: 'The person said the admin center filters on it.', scope: { paths: ['flows/**'] }, source: { who: 'user' } });
  assert.doesNotMatch(withWhy.text, /No reason recorded/);
});

test('job 5: with "render": false nothing is written and status says so', () => {
  const p = project({ claudeMd: null });
  fs.mkdirSync(p.abs('.mnemos'), { recursive: true });
  fs.writeFileSync(p.abs('.mnemos/config.json'), '{ "render": false }\n');
  p.call('remember', MEM.scripts);
  p.call('remember', MEM.templates);
  assert.ok(!fs.existsSync(p.abs('CLAUDE.md')));
  assert.ok(!fs.existsSync(p.abs('.claude/rules/mnemos')));
  assert.match(p.call('status', {}).text, /rendering is off/);
});

test('job 5: status shows where memories reach Claude', () => {
  const p = project();
  p.call('remember', MEM.scripts);
  p.call('remember', MEM.templates);
  p.call('remember', MEM.upload);
  const st = p.call('status', {}).text;
  assert.match(st, /Instruction files: CLAUDE\.md section 1 rule\(s\); \.claude\/rules\/mnemos\/ 1 file\(s\) \(site-web-templates\.md\); hooks only \(commands, tasks, local\) 1\./);
  assert.match(st, /Edited by hand, waiting to be turned into memories: none/);
});
