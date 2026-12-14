import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openStore, MnemosError } from '../lib/store.mjs';
import { tempProject, clock, FAKE } from './helpers.mjs';

const open = (dir = tempProject()) => openStore({ projectDir: dir, env: {}, now: clock() });
const code = (c) => (e) => e instanceof MnemosError && e.code === c;

const decision = {
  kind: 'decision',
  statement: 'Deploy the portal with `pac pages upload --modelVersion 2`.',
  rationale: 'The site uses the enhanced data model.',
  source: { who: 'user', author: 'Ana', quote: 'always upload with model version 2' },
  scope: { commands: ['pac pages upload'], tasks: ['deploy'] },
};

test('create writes one JSON file per memory, with store metadata and a .gitignore', () => {
  const s = open();
  const { memory } = s.create(decision, { session: 'sess-1' });
  assert.match(memory.id, /^mn_20261213_[0-9a-f]{6}$/);
  assert.equal(memory.revision, 1);
  assert.equal(memory.lifecycle.status, 'active');
  assert.equal(memory.source.session, 'sess-1');
  assert.equal(memory.source.author, 'Ana');
  const file = path.join(s.dir, 'memories', `${memory.id}.json`);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), memory);
  assert.ok(fs.readFileSync(file, 'utf8').endsWith('}\n'));
  assert.match(fs.readFileSync(path.join(s.dir, '.gitignore'), 'utf8'), /^state\/$/m);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.dir, 'meta.json'), 'utf8')).store_version, 1);
  assert.deepEqual(s.get(memory.id), memory);
  assert.equal(s.get('mn_20261213_000000'), null);
});

test('secrets never reach disk, and the caller learns what was removed', () => {
  const s = open();
  const { memory, redactions } = s.create({
    kind: 'lesson',
    statement: `Authenticate before uploading: pac auth create --clientSecret ${FAKE.clientSecret}`,
    rationale: `Upload failed until auth; token was ${FAKE.github}`,
    source: { who: 'observed', quote: `export API_KEY=${FAKE.anthropic}` },
    scope: { commands: ['pac pages upload'] },
  });
  const raw = fs.readFileSync(path.join(s.dir, 'memories', `${memory.id}.json`), 'utf8');
  for (const secret of [FAKE.clientSecret, FAKE.github, FAKE.anthropic]) assert.ok(!raw.includes(secret));
  assert.match(memory.statement, /--clientSecret \[redacted\]/);
  assert.ok(redactions.length >= 2);
});

test('secret env values are removed even without a known shape', () => {
  const dir = tempProject();
  const s = openStore({ projectDir: dir, env: { PORTAL_CLIENT_SECRET: 'quiet-value-998877' }, now: clock() });
  const { memory } = s.create({ statement: 'Login uses quiet-value-998877 from the vault.', scope: { global: true } });
  assert.equal(memory.statement, 'Login uses [redacted] from the vault.');
});

test('quotes are clipped: a quote, never a transcript', () => {
  const { memory } = open().create({ ...decision, source: { who: 'user', quote: 'word '.repeat(200) } });
  assert.ok(memory.source.quote.length <= 280);
});

test('invalid input is refused with reasons, and nothing is written', () => {
  const dir = tempProject();
  const s = open(dir);
  assert.throws(() => s.create({ statement: 'No scope here' }), (e) => code('invalid')(e) && /scope/.test(e.message));
  assert.equal(fs.existsSync(path.join(dir, '.mnemos', 'memories')), false);
});

test('ids are checked before they touch the file system', () => {
  const s = open();
  assert.throws(() => s.get('../../etc/passwd'), code('invalid'));
  assert.throws(() => s.forget('..\\..\\boot.ini'), code('invalid'));
});

test('update bumps the revision, records history, and refuses lost updates', () => {
  const s = open();
  const { memory } = s.create(decision);
  const v2 = s.update(memory.id, { rationale: 'Enhanced data model since Dec 2026.', scope: { paths: ['site/**'] } }, { expectedRevision: 1, reason: 'person clarified' });
  assert.equal(v2.revision, 2);
  assert.deepEqual(v2.scope.paths, ['site/**']);
  assert.deepEqual(v2.scope.commands, ['pac pages upload']);
  assert.deepEqual(v2.history.at(-1).changes, ['rationale', 'scope']);
  assert.equal(v2.history.at(-1).reason, 'person clarified');
  assert.throws(() => s.update(memory.id, { statement: 'x' }, { expectedRevision: 1 }), code('conflict'));
  assert.throws(() => s.update(memory.id, { id: 'mn_20261213_ffffff' }), code('invalid'));
  assert.throws(() => s.update(memory.id, { scope: { commands: [], tasks: [], paths: [] } }), code('invalid'));
  assert.equal(s.get(memory.id).revision, 2);
});

test('lifecycle: expire, reactivate, retire; illegal moves are refused', () => {
  const s = open();
  const { memory } = s.create({ ...decision, until: { type: 'branch_merged', value: 'release/1.4' } });
  assert.equal(s.expire(memory.id, { reason: 'release/1.4 merged' }).lifecycle.status, 'expired');
  assert.throws(() => s.markStale(memory.id), code('transition'));
  assert.equal(s.reactivate(memory.id).lifecycle.status, 'active');
  const retired = s.retire(memory.id, { reason: 'no longer used' });
  assert.equal(retired.lifecycle.status, 'retired');
  assert.equal(retired.lifecycle.status_reason, 'no longer used');
  assert.throws(() => s.setStatus(memory.id, 'superseded'), code('invalid'));
  assert.equal(retired.revision, 4);
});

test('supersede links old and new, both ways', () => {
  const s = open();
  const old = s.create({ statement: 'Upload the portal with pac paportal upload.', scope: { commands: ['pac paportal upload'] } }).memory;
  const neu = s.create({ statement: 'Upload the portal with pac pages upload; paportal is deprecated.', scope: { commands: ['pac pages upload'] } }).memory;
  const { old: o, replacement: r } = s.supersede(old.id, neu.id, { reason: 'paportal renamed to pages' });
  assert.equal(o.lifecycle.status, 'superseded');
  assert.equal(o.lifecycle.superseded_by, neu.id);
  assert.deepEqual(r.lifecycle.supersedes, [old.id]);
  assert.throws(() => s.supersede(old.id, neu.id), code('transition'));
  assert.throws(() => s.supersede(neu.id, neu.id), code('invalid'));
});

test('violations escalate remind -> block at block_after, as Claude set it', () => {
  const s = open();
  const { memory } = s.create({
    kind: 'rule',
    statement: 'Never edit files in .portalconfig/: pac regenerates them.',
    scope: { paths: ['**/.portalconfig/**'] },
    enforcement: { level: 'remind', match: { tool: 'Edit|Write', path_glob: '**/.portalconfig/**' }, block_after: 2 },
  });
  let res = s.recordViolation(memory.id, { evidence: 'Edit site/.portalconfig/manifest.yml' });
  assert.equal(res.escalated, false);
  res = s.recordViolation(memory.id, { evidence: `person: I told you not to (token=${FAKE.clientSecret})` });
  assert.equal(res.escalated, true);
  assert.equal(res.memory.enforcement.level, 'block');
  assert.equal(res.memory.enforcement.violations.length, 2);
  assert.ok(!JSON.stringify(res.memory).includes(FAKE.clientSecret));
  assert.deepEqual(res.memory.history.slice(-2).map((h) => h.event), ['violation', 'escalated']);
});

test('list filters by status, kind and the moment (path, command, text)', () => {
  const dir = tempProject();
  const s = open(dir);
  const a = s.create(decision).memory;
  const b = s.create({ kind: 'rule', statement: 'Use {% include %} for the header.', scope: { paths: ['site/web-templates/**'] } }).memory;
  const c = s.create({ kind: 'rule', statement: 'Keep commits small.', scope: { global: true } }).memory;
  s.retire(c.id);
  const ids = (r) => r.memories.map((m) => m.id);
  assert.deepEqual(ids(s.list()), [a.id, b.id, c.id]);
  assert.deepEqual(ids(s.list({ status: 'active' })), [a.id, b.id]);
  assert.deepEqual(ids(s.list({ kind: 'rule' })), [b.id, c.id]);
  assert.deepEqual(ids(s.list({ status: 'active', at: { path: path.join(dir, 'site', 'web-templates', 'Header.html') } })), [b.id]);
  assert.deepEqual(ids(s.list({ status: 'active', at: { command: 'pac pages upload --path site' } })), [a.id]);
  assert.deepEqual(ids(s.list({ status: 'active', at: { text: 'please deploy' } })), [a.id]);
  assert.deepEqual(ids(s.list({ status: 'active', at: { path: 'flows/a.json' } })), []);
});

test('unreadable files are reported, not fatal; newer formats are refused', () => {
  const s = open();
  const ok = s.create(decision).memory;
  fs.writeFileSync(path.join(s.dir, 'memories', 'mn_20261213_aaaaaa.json'), '{ broken');
  fs.writeFileSync(path.join(s.dir, 'memories', 'mn_20261213_bbbbbb.json'), JSON.stringify({ schema_version: 99 }));
  fs.writeFileSync(path.join(s.dir, 'memories', 'notes.json'), '{}');
  const { memories, problems } = s.list();
  assert.deepEqual(memories.map((m) => m.id), [ok.id]);
  assert.equal(problems.length, 3);
  assert.throws(() => s.get('mn_20261213_bbbbbb'), code('unsupported'));
});

test('findOverlaps surfaces similar or same-scope memories for Claude to judge', () => {
  const s = open();
  const old = s.create({ statement: 'Upload the portal with pac paportal upload.', scope: { commands: ['pac paportal upload'], tasks: ['deploy'] } }).memory;
  s.create({ statement: 'Keep commits small.', scope: { global: true } });
  const hits = s.findOverlaps({ statement: 'Upload the portal with pac pages upload.', scope: { tasks: ['deploy'] } });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, old.id);
  assert.ok(hits[0].shared_scope.includes('task deploy'));
});

test('delivery stats live in state/, so committed memory files stay unchanged', () => {
  const s = open();
  const { memory } = s.create(decision);
  const file = path.join(s.dir, 'memories', `${memory.id}.json`);
  const before = fs.readFileSync(file, 'utf8');
  s.recordDelivery(memory.id, { via: 'pre_tool_use' });
  s.recordDelivery(memory.id, { via: 'pre_tool_use' });
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(s.stats(memory.id).delivered, 2);
  assert.ok(fs.existsSync(path.join(s.dir, 'state', 'stats.json')));
});

test('launched from a subfolder, the store opens at the project root, never a second store', () => {
  const repo = tempProject();
  fs.mkdirSync(path.join(repo, '.git'));
  fs.mkdirSync(path.join(repo, 'site', 'web-templates'), { recursive: true });
  const fromSub = openStore({ env: { CLAUDE_PROJECT_DIR: path.join(repo, 'site', 'web-templates') }, now: clock() });
  assert.equal(fromSub.rootInfo.via, 'git_root');
  assert.equal(fromSub.dir, path.join(repo, '.mnemos'));
  const { memory } = fromSub.create(decision);
  // A second session from another subfolder finds the same store and the same memory.
  fs.mkdirSync(path.join(repo, 'flows'));
  const fromOther = openStore({ env: { CLAUDE_PROJECT_DIR: path.join(repo, 'flows') }, now: clock() });
  assert.equal(fromOther.rootInfo.via, 'existing_store');
  assert.equal(fromOther.get(memory.id).statement, memory.statement);
  assert.equal(fs.existsSync(path.join(repo, 'site', 'web-templates', '.mnemos')), false);
  assert.equal(fs.existsSync(path.join(repo, 'flows', '.mnemos')), false);
});

test('forget deletes the file for good', () => {
  const s = open();
  const { memory } = s.create(decision);
  assert.equal(s.forget(memory.id), true);
  assert.equal(s.get(memory.id), null);
  assert.equal(s.forget(memory.id), false);
});

test('local memories live in .mnemos/local/, which git ignores; changing visibility moves the file', () => {
  const dir = tempProject();
  const s = open(dir);
  const { memory } = s.create({ ...decision, visibility: 'local', statement: 'Use my own dev environment for uploads.' });
  const local = path.join(dir, '.mnemos', 'local', `${memory.id}.json`);
  const shared = path.join(dir, '.mnemos', 'memories', `${memory.id}.json`);
  assert.ok(fs.existsSync(local) && !fs.existsSync(shared));
  assert.match(fs.readFileSync(path.join(dir, '.mnemos', '.gitignore'), 'utf8'), /^local\/$/m);
  assert.equal(s.list().memories.length, 1);
  assert.equal(s.get(memory.id).visibility, 'local');

  s.update(memory.id, { visibility: 'shared' }, { reason: 'the team uses it too' });
  assert.ok(!fs.existsSync(local) && fs.existsSync(shared));
  assert.equal(s.list().memories.length, 1);
  assert.equal(s.forget(memory.id), true);
  assert.equal(s.list().memories.length, 0);
  assert.throws(() => s.create({ ...decision, visibility: 'team' }), code('invalid'));
});

test('a store from before local memories gets local/ added to its .gitignore before any local write', () => {
  const dir = tempProject();
  fs.mkdirSync(path.join(dir, '.mnemos', 'memories'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.mnemos', '.gitignore'), 'state/\n*.tmp\n');
  fs.writeFileSync(path.join(dir, '.mnemos', 'memories', 'mn_20261201_aaaaaa.json'), JSON.stringify({ ...open(tempProject()).create(decision).memory, id: 'mn_20261201_aaaaaa', visibility: undefined }));
  const s = open(dir);
  assert.equal(s.get('mn_20261201_aaaaaa').visibility, 'shared', 'files without the field read as shared');
  s.create({ ...decision, visibility: 'local', statement: 'Personal.' });
  const gi = fs.readFileSync(path.join(dir, '.mnemos', '.gitignore'), 'utf8');
  assert.match(gi, /^state\/$/m);
  assert.match(gi, /^local\/$/m);
});
