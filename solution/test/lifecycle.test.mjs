// Job 2 — know when a memory stops applying. Scenarios on a real git repository: what a memory
// depends on disappears (it goes stale and stops being applied), or the project change it was
// waiting for happens (it expires). Played through the real hook entry and MCP tools.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { handleEvent } from '../hooks/mnemos-hook.mjs';
import { openStore } from '../lib/store.mjs';
import { callTool } from '../mcp/tools.mjs';
import { tempProject, clock } from './helpers.mjs';

const git = (root, ...args) => execFileSync('git', ['-c', 'user.name=Mnemos Test', '-c', 'user.email=test@example.invalid', '-c', 'init.defaultBranch=main', ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });

/** A Power Pages repo with one commit on main. Memories are made "now" (after that commit). */
function repo() {
  const root = tempProject();
  git(root, 'init', '-q');
  git(root, 'checkout', '-q', '-b', 'main');
  const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
  write('package.json', JSON.stringify({ name: 'contoso-portal', scripts: { 'deploy:pages': 'pac pages upload --path site --modelVersion 2', build: 'vite build' }, dependencies: { react: '^17.0.2' } }, null, 2));
  write('site/web-templates/Header.webtemplate.source.html', '<header></header>\n');
  write('site/sitesettings.yml', 'Webapi/contact/enabled: true\nWebapi/contact/fields: firstname,lastname\n');
  write('src/api/users.js', 'export function fetchUser(id) { return fetch(`/_api/contacts(${id})`); }\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'initial portal');
  const now = clock(new Date(Date.now() + 60000).toISOString());
  const store = openStore({ projectDir: root, env: {}, now, homeDir: null });
  return { root, now, store, write, rm: (rel) => fs.rmSync(path.join(root, rel), { recursive: true, force: true }) };
}

function session(p, id = `s-${Math.random().toString(16).slice(2)}`) {
  p.pluginData ??= tempProject();
  const send = (event, fields) => {
    const r = handleEvent({ hook_event_name: event, session_id: id, cwd: p.root, ...fields }, { env: { CLAUDE_PROJECT_DIR: p.root, CLAUDE_PLUGIN_DATA: p.pluginData }, now: p.now, homeDir: null });
    const log = path.join(p.root, '.mnemos', 'state', 'hook-errors.log');
    assert.ok(!fs.existsSync(log), fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
    return r;
  };
  const ctx = (r) => r?.hookSpecificOutput?.additionalContext ?? null;
  return {
    start: () => ctx(send('SessionStart', { source: 'startup' })),
    prompt: (prompt) => ctx(send('UserPromptSubmit', { prompt })),
    pre: (tool_name, tool_input) => send('PreToolUse', { tool_name, tool_input }),
    post: (tool_name, tool_input) => ctx(send('PostToolUse', { tool_name, tool_input, tool_response: {} })),
    stop: () => { const r = send('Stop', { stop_hook_active: false }); return r?.decision === 'block' ? r.reason : null; },
  };
}
const status = (p, id) => p.store.get(id).lifecycle;

// ================================================================ stale: what it depends on is gone

test('job 2: a deploy rule whose npm script was removed stops being applied, is reviewed once, and comes back with the script', () => {
  const p = repo();
  const m = p.store.create({
    kind: 'decision', statement: 'Deploy the portal with `npm run deploy:pages`.', rationale: 'It pins --modelVersion 2.',
    scope: { commands: ['npm run deploy:pages'], tasks: ['deploy'] }, anchors: [{ type: 'npm_script', value: 'deploy:pages' }], source: { who: 'user' },
  }).memory;
  const s1 = session(p);
  assert.equal(s1.start(), null, 'nothing changed');
  assert.match(s1.prompt('Deploy the portal to dev'), new RegExp(m.id));

  // Someone replaced the script with a pipeline.
  const pkg = JSON.parse(fs.readFileSync(path.join(p.root, 'package.json'), 'utf8'));
  delete pkg.scripts['deploy:pages'];
  p.write('package.json', JSON.stringify(pkg, null, 2));

  const s2 = session(p);
  const brief = s2.start();
  assert.match(brief, /No longer applied until reviewed/);
  assert.match(brief, /package\.json no longer has the script "deploy:pages"/);
  assert.equal(status(p, m.id).status, 'stale');
  assert.equal(s2.prompt('Deploy the portal to dev'), null, 'an outdated instruction is not delivered');
  const ask = s2.stop();
  assert.match(ask, new RegExp(`Memory ${m.id}`));
  assert.match(ask, /update it[\s\S]*restore it[\s\S]*don't retire it yourself: tell the person and propose retiring it/);
  assert.equal(ask.match(/no longer has the script/g).length, 1, 'the missing script is named once');
  assert.equal(s2.stop(), null, 'asked once');

  // The script comes back (another branch, a revert): applies again, by itself.
  pkg.scripts['deploy:pages'] = 'pac pages upload --path site --modelVersion 2';
  p.write('package.json', JSON.stringify(pkg, null, 2));
  assert.match(session(p).start(), /Applies again/);
  assert.equal(status(p, m.id).status, 'active');
});

test('job 2: a rule about a folder that was deleted goes stale; rules about other folders are untouched', () => {
  const p = repo();
  const t = p.store.create({ kind: 'rule', statement: "Include the header with {% include 'Header' %}.", scope: { paths: ['site/web-templates/**'] }, source: { who: 'user' } }).memory;
  const other = p.store.create({ kind: 'rule', statement: 'Keep site settings sorted.', scope: { paths: ['site/sitesettings.yml'] }, source: { who: 'user' } }).memory;
  p.rm('site/web-templates');
  const s = session(p);
  assert.match(s.start(), /site\/web-templates no longer exists \(where it applies\)/);
  assert.equal(status(p, t.id).status, 'stale');
  assert.equal(status(p, other.id).status, 'active');
});

test('job 2: removing a config key in an edit flags the memory right away, in the same session', () => {
  const p = repo();
  const m = p.store.create({
    kind: 'decision', statement: 'Read contacts through the Web API, not FetchXML in Liquid.',
    scope: { paths: ['site/web-templates/**'] }, anchors: [{ type: 'text', value: 'Webapi/contact/enabled', in: 'site/sitesettings.yml' }], source: { who: 'user' },
  }).memory;
  const s = session(p);
  s.start();
  p.write('site/sitesettings.yml', 'Webapi/account/enabled: true\n');
  const note = s.post('Edit', { file_path: path.join(p.root, 'site/sitesettings.yml'), old_string: 'contact', new_string: 'account' });
  assert.match(note, /No longer applied until reviewed/);
  assert.match(note, /site\/sitesettings\.yml no longer contains `Webapi\/contact\/enabled`/);
  assert.equal(status(p, m.id).status, 'stale');
  assert.match(s.stop(), new RegExp(m.id));
});

test('job 2: a renamed function is noticed at session start', () => {
  const p = repo();
  const m = p.store.create({ kind: 'lesson', statement: 'Call fetchUser with the contact id, never the email.', scope: { paths: ['src/**'] }, anchors: [{ type: 'symbol', value: 'fetchUser', in: 'src/api' }], source: { who: 'observed' } }).memory;
  assert.equal(session(p).start(), null);
  p.write('src/api/users.js', 'export function getContact(id) { return fetch(`/_api/contacts(${id})`); }\n');
  assert.match(session(p).start(), /the symbol fetchUser is no longer found in src\/api/);
  assert.equal(status(p, m.id).status, 'stale');
});

test('job 2: a stale memory is no longer enforced either', () => {
  const p = repo();
  const m = p.store.create({
    kind: 'rule', statement: 'Never edit web templates by hand; they are generated.', scope: { paths: ['site/web-templates/**'] },
    enforcement: { level: 'block', match: { tool: 'Edit|Write', path_glob: 'site/web-templates/**' } }, source: { who: 'user' },
  }).memory;
  const s = session(p);
  const edit = { file_path: path.join(p.root, 'site/web-templates/Header.webtemplate.source.html'), content: 'x' };
  assert.equal(s.pre('Write', edit).hookSpecificOutput.permissionDecision, 'deny');
  p.rm('site/web-templates');
  session(p).start();
  assert.equal(status(p, m.id).status, 'stale');
  assert.equal(session(p).pre('Write', edit), null, 'an outdated block does not stand in the way');
});

// ================================================================ expired: the change it waited for happened

test('job 2: "until the redesign is merged" expires when the branch is merged, not when it is merely created', () => {
  const p = repo();
  git(p.root, 'checkout', '-q', '-b', 'feature/redesign');
  const m = p.store.create({
    kind: 'rule', statement: "Don't change the header template until the redesign is merged.", rationale: 'The redesign rewrites it.',
    scope: { paths: ['site/web-templates/**'] }, until: { type: 'branch_merged', value: 'feature/redesign' }, source: { who: 'user' },
  }).memory;
  assert.equal(session(p).start(), null, 'a branch with nothing in it is not merged');

  p.write('site/web-templates/Header.webtemplate.source.html', '<header class="new"></header>\n');
  git(p.root, 'commit', '-q', '-am', 'redesign header');
  git(p.root, 'checkout', '-q', 'main');
  assert.equal(session(p).start(), null, 'committed on the branch, not merged yet');
  assert.equal(status(p, m.id).status, 'active');

  git(p.root, 'merge', '-q', '--no-ff', '-m', "Merge branch 'feature/redesign'", 'feature/redesign');
  const s = session(p);
  const note = s.post('Bash', { command: "git merge --no-ff feature/redesign -m \"Merge branch 'feature/redesign'\"" });
  assert.match(note, /Expired: .*feature\/redesign was merged into main/);
  assert.equal(status(p, m.id).status, 'expired');
  assert.match(status(p, m.id).status_reason, /End condition met/);
});

test('job 2: a merged branch that was deleted afterwards still counts as merged', () => {
  const p = repo();
  git(p.root, 'checkout', '-q', '-b', 'release/1.4');
  p.write('site/sitesettings.yml', 'Webapi/contact/enabled: true\nrelease: 1.4\n');
  git(p.root, 'commit', '-q', '-am', 'release 1.4');
  git(p.root, 'checkout', '-q', 'main');
  const m = p.store.create({ kind: 'rule', statement: 'No uploads to dev until release/1.4 is merged.', scope: { commands: ['pac pages upload'] }, until: { type: 'branch_merged', value: 'release/1.4' }, source: { who: 'user' } }).memory;
  git(p.root, 'merge', '-q', '--no-ff', '-m', "Merge branch 'release/1.4'", 'release/1.4');
  git(p.root, 'branch', '-q', '-D', 'release/1.4');
  assert.match(session(p).start(), /has a commit merging release\/1\.4/);
  assert.equal(status(p, m.id).status, 'expired');
});

test('job 2: "until v1.4.0 is released" expires when the tag exists; "until we drop React 17" when package.json changes', () => {
  const p = repo();
  const tag = p.store.create({ kind: 'known_issue', statement: 'The contact form double-submits; warn testers.', scope: { tasks: ['test'] }, until: { type: 'tag_exists', value: 'v1.4.0' }, source: { who: 'user' } }).memory;
  const react = p.store.create({ kind: 'rule', statement: 'Use class components in src/legacy; hooks break on React 17 there.', scope: { paths: ['src/**'] }, until: { type: 'file_lacks', value: 'package.json', pattern: '"react": "^17' }, source: { who: 'user' } }).memory;
  const s = session(p);
  assert.equal(s.start(), null);
  git(p.root, 'tag', 'v1.4.0');
  assert.match(s.post('Bash', { command: 'git tag v1.4.0' }), /the tag v1\.4\.0 exists/);
  p.write('package.json', fs.readFileSync(path.join(p.root, 'package.json'), 'utf8').replace('^17.0.2', '^18.3.1'));
  assert.match(s.post('Edit', { file_path: path.join(p.root, 'package.json'), old_string: '17', new_string: '18' }), /package\.json no longer contains `"react": "\^17`/);
  assert.equal(status(p, tag.id).status, 'expired');
  assert.equal(status(p, react.id).status, 'expired');
});

test('job 2: dates still work when time really is the reason', () => {
  const p = repo();
  const m = p.store.create({ kind: 'rule', statement: 'Freeze uploads to production during the audit.', scope: { tasks: ['deploy'] }, until: { type: 'date', value: '2026-01-31' }, source: { who: 'user' } }).memory;
  assert.match(session(p).start(), /the date 2026-01-31 has passed/);
  assert.equal(status(p, m.id).status, 'expired');
});

// ================================================================ Claude decides, through the tools

test('job 2: restore refuses while the dependency is still gone; fixing the anchor first works', () => {
  const p = repo();
  const m = p.store.create({ kind: 'decision', statement: 'Deploy with `npm run deploy:pages`.', scope: { tasks: ['deploy'] }, anchors: [{ type: 'npm_script', value: 'deploy:pages' }], source: { who: 'user' } }).memory;
  const pkg = JSON.parse(fs.readFileSync(path.join(p.root, 'package.json'), 'utf8'));
  pkg.scripts.deploy = pkg.scripts['deploy:pages'];
  delete pkg.scripts['deploy:pages'];
  p.write('package.json', JSON.stringify(pkg, null, 2));
  const s = session(p, 'review');
  s.start();
  const ctx = { env: { CLAUDE_PROJECT_DIR: p.root }, now: p.now, gitAuthor: () => null, homeDir: null };
  const text = (r) => r.content.map((c) => c.text).join('\n');

  const refused = callTool('restore', { id: m.id, reason: 'still true' }, ctx);
  assert.equal(refused.isError, true);
  assert.match(text(refused), /still depends on something that is gone/);

  assert.ok(!callTool('update', { id: m.id, patch: { statement: 'Deploy with `npm run deploy`.', anchors: [{ type: 'npm_script', value: 'deploy' }] }, reason: 'script renamed to deploy' }, ctx).isError);
  s.post('mcp__plugin_mnemos_memory__update', { id: m.id, patch: {}, reason: 'x' });
  assert.equal(s.stop(), null, 'Claude dealt with it: nothing left to ask');
  assert.match(session(p).start(), /Applies again/, 'with a valid anchor it comes back by itself');
  assert.equal(status(p, m.id).status, 'active');
});

test('job 2: an expired memory cannot be restored while its end condition still holds', () => {
  const p = repo();
  const m = p.store.create({ kind: 'rule', statement: 'Freeze uploads during the audit.', scope: { tasks: ['deploy'] }, until: { type: 'date', value: '2026-01-31' }, source: { who: 'user' } }).memory;
  session(p).start();
  const ctx = { env: { CLAUDE_PROJECT_DIR: p.root }, now: p.now, gitAuthor: () => null, homeDir: null };
  const r = callTool('restore', { id: m.id, reason: 'audit extended' }, ctx);
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /end condition is still met/);
  assert.ok(!callTool('update', { id: m.id, patch: { until: { type: 'date', value: '2027-03-31' } }, reason: 'audit extended' }, ctx).isError);
  assert.ok(!callTool('restore', { id: m.id, reason: 'audit extended to March' }, ctx).isError);
  assert.equal(status(p, m.id).status, 'active');
});

test('job 2: end conditions are validated: pattern only where it means something', () => {
  const p = repo();
  assert.throws(() => p.store.create({ statement: 'x', scope: { global: true }, until: { type: 'file_contains', value: 'package.json' } }), /pattern/);
  assert.throws(() => p.store.create({ statement: 'x', scope: { global: true }, until: { type: 'tag_exists', value: 'v1.4', pattern: 'x' } }), /only for file_contains/);
  assert.throws(() => p.store.create({ statement: 'x', scope: { global: true }, anchors: [{ type: 'text', value: 'Webapi/contact/enabled' }] }), /the file that must contain/);
});
