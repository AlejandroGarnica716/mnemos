// The MCP tool handlers, called directly (no protocol): behaviour, errors, engine rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { TOOLS, callTool } from '../mcp/tools.mjs';
import { tempProject, clock, FAKE } from './helpers.mjs';

function project() {
  const dir = tempProject();
  fs.mkdirSync(path.join(dir, '.git'));
  const ctx = { env: { CLAUDE_PROJECT_DIR: dir }, now: clock(), gitAuthor: () => 'Ana', homeDir: null };
  const call = (name, args) => callTool(name, args, ctx);
  const text = (r) => r.content.map((c) => c.text).join('\n');
  const idOf = (r) => text(r).match(/mn_\d{8}_[0-9a-f]{6}/)[0];
  return { dir, call, text, idOf };
}

const decision = {
  kind: 'decision',
  statement: 'Upload the portal with `pac pages upload --modelVersion 2`.',
  rationale: 'The site uses the enhanced data model.',
  scope: { commands: ['pac pages upload'], tasks: ['deploy'] },
  source: { who: 'user', quote: 'always upload with model version 2' },
};

test('every tool has a title, a description with an example, and a closed input schema', () => {
  assert.deepEqual(TOOLS.map((t) => t.name), ['remember', 'recall', 'update', 'retire', 'restore', 'report_violation', 'forget', 'render', 'review', 'keep', 'status']);
  for (const t of TOOLS) {
    assert.ok(t.title && t.description.includes('Example'), `${t.name}: title/example`);
    assert.equal(t.inputSchema.type, 'object');
    assert.equal(t.inputSchema.additionalProperties, false);
    for (const r of t.inputSchema.required || []) assert.ok(r in t.inputSchema.properties, `${t.name}: required ${r}`);
    assert.equal(typeof t.annotations.readOnlyHint, 'boolean');
  }
  for (const ro of ['recall', 'status']) assert.equal(TOOLS.find((t) => t.name === ro).annotations.readOnlyHint, true);
  assert.equal(TOOLS.find((t) => t.name === 'forget').annotations.destructiveHint, true);
});

test('remember saves into <project>/.mnemos with the git author, and recall finds it', () => {
  const { dir, call, text, idOf } = project();
  const r = call('remember', decision);
  assert.equal(r.isError, undefined);
  assert.match(text(r), /^Saved mn_/);
  const id = idOf(r);
  const file = path.join(dir, '.mnemos', 'memories', `${id}.json`);
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(stored.source.author, 'Ana');
  assert.deepEqual(stored.scope.commands, ['pac pages upload']);
  assert.match(text(call('recall', { command: 'pac pages upload --path site' })), new RegExp(id));
  assert.match(text(call('recall', { text: 'deploy' })), new RegExp(id));
  assert.match(text(call('recall', { command: 'pac pages list' })), /Nothing found/);
  assert.match(text(call('recall', { id })), /history \(latest\):\n {2}rev 1 .* created/);
});

test('invalid input comes back as a tool error naming the fields, and writes nothing', () => {
  const { dir, call, text } = project();
  const r = call('remember', { statement: 'No scope', scope: {}, until: { type: 'date', value: 'soon' } });
  assert.equal(r.isError, true);
  assert.match(text(r), /^Not saved: .*scope/);
  assert.match(text(r), /lifecycle\.until\.value/);
  assert.equal(fs.existsSync(path.join(dir, '.mnemos', 'memories')), false);
  assert.match(text(call('remember', { ...decision, colour: 'blue' })), /unknown field\(s\) colour/);
  assert.match(text(call('remember', { scope: { global: true } })), /missing required field\(s\): statement/);
  assert.match(text(call('recall', { id: 'mn_20261213_000000' })), /No memory/);
  assert.equal(callTool('no_such_tool', {}, {}), null);
});

test('similar memories: needs_decision first, then supersedes / merge_into / force_new', () => {
  const { dir, call, text, idOf } = project();
  const old = idOf(call('remember', { statement: 'Upload the portal with pac paportal upload.', scope: { commands: ['pac paportal upload'], tasks: ['deploy'] } }));
  const newer = { statement: 'Upload the portal with pac pages upload; paportal is deprecated.', scope: { commands: ['pac pages upload'], tasks: ['deploy'] } };

  const ask = call('remember', newer);
  assert.match(text(ask), /^status: needs_decision/);
  assert.match(text(ask), new RegExp(old));
  assert.equal(fs.readdirSync(path.join(dir, '.mnemos', 'memories')).length, 1);

  const both = call('remember', { ...newer, resolution: { supersedes: [old], force_new: true } });
  assert.equal(both.isError, true);

  const sup = call('remember', { ...newer, resolution: { supersedes: [old] } });
  assert.match(text(sup), /Superseded: /);
  const neu = idOf(sup);
  assert.match(text(call('recall', { id: old })), new RegExp(`\\[superseded\\][\\s\\S]*replaced by: ${neu}`));

  const merged = call('remember', { statement: 'Upload the portal with pac pages upload --modelVersion 2.', scope: { tasks: ['publish'] }, resolution: { merge_into: neu } });
  assert.match(text(merged), new RegExp(`Merged into ${neu} \\(now rev 3\\)`));
  assert.match(text(merged), /tasks deploy, publish/);

  const forced = call('remember', { ...newer, statement: 'Upload with pac pages upload from the site folder.', resolution: { force_new: true } });
  assert.match(text(forced), /^Saved /);
  assert.match(text(call('remember', { ...newer, resolution: { supersedes: ['mn_20261213_000000'] } })), /no memory mn_20261213_000000/);
});

test('secrets in a remember call are redacted and the caller is told', () => {
  const { dir, call, text, idOf } = project();
  const r = call('remember', {
    kind: 'lesson',
    statement: `Authenticate first: pac auth create --clientSecret ${FAKE.clientSecret}`,
    rationale: `Upload failed with ${FAKE.github} in the env`,
    scope: { commands: ['pac pages upload'] },
    source: { who: 'observed' },
  });
  assert.match(text(r), /Secrets removed before saving/);
  const raw = fs.readFileSync(path.join(dir, '.mnemos', 'memories', `${idOf(r)}.json`), 'utf8');
  assert.ok(!raw.includes(FAKE.clientSecret) && !raw.includes(FAKE.github));
  assert.ok(!text(r).includes(FAKE.clientSecret));
});

test('update, retire, restore follow revisions and lifecycle rules', () => {
  const { call, text, idOf } = project();
  const id = idOf(call('remember', decision));
  assert.match(text(call('update', { id, patch: { scope: { paths: ['site/**'] } }, reason: 'scope clarified', expected_revision: 1 })), /now rev 2[\s\S]*paths site\/\*\*; commands pac pages upload/);
  const stale = call('update', { id, patch: { statement: 'x' }, reason: 'r', expected_revision: 1 });
  assert.equal(stale.isError, true);
  assert.match(text(stale), /revision 2, not 1[\s\S]*Call recall/);
  assert.match(text(call('update', { id, patch: { source: {} }, reason: 'r' })), /unknown|cannot patch/);
  assert.match(text(call('retire', { id, reason: 'not needed' })), /Retired .*[\s\S]*status reason: not needed/);
  assert.match(text(call('recall', { text: 'pac' })), /Nothing found/);
  assert.match(text(call('recall', { text: 'pac', status: ['retired'] })), new RegExp(id));
  assert.match(text(call('restore', { id, reason: 'needed after all' })), /active again/);
  assert.match(text(call('retire', { id: 'mn_20261213_000000', reason: 'x' })), /Not retired: no memory/);
});

test('report_violation escalates a remind rule with a match to block', () => {
  const { call, text, idOf } = project();
  const id = idOf(call('remember', {
    kind: 'rule',
    statement: 'Never edit files in .portalconfig/: pac regenerates them.',
    scope: { paths: ['**/.portalconfig/**'] },
    enforcement: { level: 'remind', match: { tool: 'Edit|Write', path_glob: '**/.portalconfig/**' }, block_after: 2 },
  }));
  assert.match(text(call('report_violation', { id, evidence: 'edited site/.portalconfig/manifest.yml' })), /Violation 1 of 2/);
  assert.match(text(call('report_violation', { id, evidence: 'person: I told you not to' })), /now BLOCKS/);
  assert.match(text(call('status', {})), new RegExp(`Blocking rules: ${id}`));
  const soft = idOf(call('remember', { kind: 'rule', statement: 'Keep commits small.', scope: { global: true } }));
  assert.match(text(call('report_violation', { id: soft, evidence: 'big commit' })), /can remind but never block/);
});

test('forget needs the person\'s confirmation', () => {
  const { call, text, idOf } = project();
  const id = idOf(call('remember', decision));
  const r = call('forget', { id, person_confirmed: false });
  assert.equal(r.isError, true);
  assert.match(text(r), /use retire/);
  assert.match(text(call('forget', { id, person_confirmed: true })), /Deleted/);
  assert.match(text(call('recall', { id })), /No memory/);
});

test('status explains where memories live and why, from a subfolder too', () => {
  const { dir, call, text } = project();
  fs.mkdirSync(path.join(dir, 'site'));
  const ctxSub = { env: { CLAUDE_PROJECT_DIR: path.join(dir, 'site') }, now: clock(), gitAuthor: null, homeDir: null };
  assert.match(text(callTool('status', {}, ctxSub)), /the git repository root[\s\S]*not created yet/);
  call('remember', decision);
  const s = text(callTool('status', {}, ctxSub));
  assert.match(s, /an existing \.mnemos\/ folder/);
  assert.match(s, /Memories: 1 — active 1/);
  assert.ok(s.includes(path.join(dir, '.mnemos')));
});

test('a store inside the plugin installation is refused with a clear message', () => {
  // A plugin folder with no git repo around it: the launch folder would be the plugin itself.
  const pluginDir = tempProject();
  const r = callTool('status', {}, { env: { CLAUDE_PROJECT_DIR: pluginDir, CLAUDE_PLUGIN_ROOT: pluginDir }, homeDir: null, gitAuthor: null });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /cannot open the project store: .*plugin installation/);
});

test('remember: an email in a shared memory gets a note; a local memory is kept out of git', () => {
  const { dir, call, text, idOf } = project();
  const shared = call('remember', { kind: 'rule', statement: 'Authenticate pac as ana.dev@example.com.', scope: { commands: ['pac auth'] }, source: { who: 'user' } });
  assert.match(text(shared), /contains an email address and will be committed/);
  const local = call('remember', { kind: 'rule', visibility: 'local', statement: 'Use the sandbox at contoso-ana.crm.dynamics.com for my tests.', scope: { commands: ['pac org'] }, source: { who: 'user' } });
  assert.doesNotMatch(text(local), /will be committed/);
  assert.match(text(local), /\[active, local\]/);
  assert.ok(fs.existsSync(path.join(dir, '.mnemos', 'local', `${idOf(local)}.json`)));
  assert.match(text(call('status', {})), /Shared \(committed\): 1; local \(this machine only\): 1/);
});
