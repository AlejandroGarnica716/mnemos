// Nothing Mnemos keeps between sessions may hold a secret. These tests plant fake secrets in every
// place text could be copied from, drive the real hooks and tools, and search every file written.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { handleEvent } from '../hooks/mnemos-hook.mjs';
import { openJournal } from '../lib/journal.mjs';
import { addStale } from '../lib/capture.mjs';
import { callTool } from '../mcp/tools.mjs';
import { commandFamily } from '../lib/scope.mjs';
import { redactString } from '../lib/redact.mjs';
import { findGit } from '../lib/git.mjs';
import { tempProject, FAKE } from './helpers.mjs';

const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : []);

function session() {
  const root = tempProject();
  const data = tempProject();
  const home = tempProject();
  fs.mkdirSync(path.join(root, '.git'));
  const env = { CLAUDE_PROJECT_DIR: root, CLAUDE_PLUGIN_DATA: data, PATH: process.env.PATH };
  const ev = (hook_event_name, extra = {}) => handleEvent({ hook_event_name, session_id: 's1', cwd: root, ...extra }, { env, homeDir: home });
  const tool = (name, args) => callTool(name, args, { env, gitAuthor: null, projectDir: root, homeDir: home });
  const stored = () => [...walk(path.join(root, '.mnemos')), ...walk(data)].map((f) => ({ f, text: fs.readFileSync(f, 'utf8').toLowerCase() }));
  const keptNowhere = (secrets) => {
    const files = stored();
    for (const [name, value] of Object.entries(secrets)) {
      for (const { f, text } of files) assert.ok(!text.includes(value.toLowerCase()), `${name} was kept in ${path.basename(f)}`);
    }
  };
  return { root, data, env, ev, tool, stored, keptNowhere };
}

// Passwords no format rule can recognise.
const PLAIN = { positional: 'zq9plainpassword', words: 'correcthorsebattery', short: 'PortalPass77' };

test('a secret on a hand-written instruction line is not copied into session state', () => {
  const s = session();
  s.tool('remember', { statement: 'Keep commits small.', scope: { global: true }, source: { who: 'user' } });
  const md = path.join(s.root, 'CLAUDE.md');
  fs.appendFileSync(md, `\nRun \`scripts/gone.ps1\` with token ${FAKE.github} and code ${PLAIN.words} before deploying.\n`);
  s.ev('SessionStart', { source: 'startup' });
  const ask = s.ev('Stop');
  assert.match(ask.reason, /CLAUDE\.md \(line \d+\) names a file or script that is gone/);
  assert.ok(!ask.reason.includes(PLAIN.words), 'the line itself is not repeated');
  s.keptNowhere({ token: FAKE.github, words: PLAIN.words });
});

test('a secret added by hand inside the Mnemos section is not copied into session state', () => {
  const s = session();
  s.tool('remember', { statement: 'Keep commits small.', scope: { global: true }, source: { who: 'user' } });
  const md = path.join(s.root, 'CLAUDE.md');
  fs.writeFileSync(md, fs.readFileSync(md, 'utf8').replace('<!-- mnemos:end -->', `- Deploy with ${FAKE.github} or ${PLAIN.words}.\n<!-- mnemos:end -->`));
  s.ev('SessionStart', { source: 'resume' });
  assert.match(s.ev('Stop').reason, /1 line\(s\) that no memory says/);
  s.keptNowhere({ token: FAKE.github, words: PLAIN.words });
});

test('secrets in failed and repeated commands are not kept', () => {
  const s = session();
  s.tool('remember', { statement: 'Upload with `pac pages upload`.', scope: { commands: ['pac pages upload'] }, source: { who: 'user' } });
  const fail = (command, error) => s.ev('PostToolUseFailure', { tool_name: 'Bash', tool_input: { command }, error });
  const ok = (command) => s.ev('PostToolUse', { tool_name: 'Bash', tool_input: { command }, tool_response: {} });
  const commands = [
    `vault login ${PLAIN.positional}`,
    `docker login -p ${PLAIN.short}`,
    `pac auth create --clientSecret ${FAKE.clientSecret}`,
    `mycli auth ${PLAIN.words}`,
    `npm publish --otp 1 --token ${FAKE.npm}`,
    `$env:API_KEY="${PLAIN.short}"; pac pages upload`,
    `${FAKE.github}`,
  ];
  for (const c of commands) {
    // The error quotes the command back, as real tools often do.
    fail(c, `Exit code 1\nError: rejected: ${c}`);
    ok(c);
  }
  s.ev('Stop');
  s.keptNowhere({ ...PLAIN, clientSecret: FAKE.clientSecret, npm: FAKE.npm, github: FAKE.github });
});

test('a failure keeps the command name and exit code, never the error text', () => {
  const s = session();
  s.tool('remember', { statement: 'Keep commits small.', scope: { global: true }, source: { who: 'user' } });
  const command = 'pac pages upload --path ./site';
  s.ev('PostToolUseFailure', { tool_name: 'Bash', tool_input: { command }, error: 'Exit code 1\nError: No active authentication profile' });
  assert.ok(s.stored().some(({ text }) => text.includes('exit code 1') && text.includes('pac pages upload')));
  s.keptNowhere({ errorText: 'authentication profile' });
});

test('secrets given to the memory tools are filtered or refused', () => {
  const s = session();
  s.tool('remember', {
    statement: `Sign in with ${FAKE.github} before uploading.`,
    rationale: 'The admin password is Hunter22!x for now.',
    scope: { tasks: ['upload'] },
    source: { who: 'user', quote: `run it with --clientSecret ${FAKE.clientSecret}` },
  });
  s.keptNowhere({ github: FAKE.github, password: 'Hunter22!x', clientSecret: FAKE.clientSecret });
});

test('command names stop before anything that could be a value', () => {
  assert.equal(commandFamily('vault login Hunter2Pass'), 'vault login');
  assert.equal(commandFamily('heroku login mytokenvalue'), 'heroku login');
  assert.equal(commandFamily('mycli auth sEcretKey'), 'mycli auth');
  assert.equal(commandFamily('tool connect abc123def'), 'tool connect');
  assert.equal(commandFamily('tool open $TOKEN'), 'tool open');
  assert.equal(commandFamily('$env:API_KEY="x1y2z3"'), '');
  assert.equal(commandFamily(FAKE.github), '');
  // Ordinary subcommands are still recognised.
  assert.equal(commandFamily('gh auth login'), 'gh auth login');
  assert.equal(commandFamily('pac auth create --name dev'), 'pac auth create');
  assert.equal(commandFamily('npm run test:e2e'), 'npm run test:e2e');
  assert.equal(commandFamily('aws s3 cp a.txt s3://b'), 'aws s3 cp');
});

test('more secret formats are recognised, and ordinary sentences are left alone', () => {
  const secrets = [
    `${'sk'}_live_${'a1B2'.repeat(6)}`,
    `${'AI'}za${'Sy_9'.repeat(9).slice(0, 35)}`,
    `abc8Q~${'x1Y2'.repeat(8)}`,
    `https://acc.blob.core.windows.net/c?sv=2024&sig=${'Ab9%2F'.repeat(5)}`,
    'the password is Summer2026!',
  ];
  for (const v of secrets) {
    const once = redactString(v, { env: {} }).text;
    assert.match(once, /\[redacted\]/, v.slice(0, 12));
    assert.equal(redactString(once, { env: {} }).text, once, 'idempotent');
  }
  for (const v of ['The password is required.', 'The password is stored in the vault.', 'Keep the sig files.']) {
    assert.equal(redactString(v, { env: {} }).text, v);
  }
});

test('git is found on PATH only, never in the project folder', () => {
  const root = tempProject();
  const planted = path.join(root, process.platform === 'win32' ? 'git.exe' : 'git');
  fs.writeFileSync(planted, 'not git', { mode: 0o755 });
  assert.equal(findGit({ root, env: { PATH: ['.', '', root].join(path.delimiter) } }), null);
  const real = findGit({ root });
  assert.ok(real && path.isAbsolute(real) && path.resolve(real) !== path.resolve(planted));
});

test('a failed command whose name matches a secret format is not kept as a journal key', () => {
  const s = session();
  const word = 'abcdefgh'.repeat(3);
  s.ev('PostToolUseFailure', { tool_name: 'Bash', tool_input: { command: `tool bearer ${word}` }, error: 'Exit code 1' });
  s.keptNowhere({ word });
});

test('text is filtered before it is shortened, so a cut secret cannot slip through', () => {
  const s = session();
  const padded = (n) => `${'x '.repeat(n)}${FAKE.github} end`;
  const fragment = FAKE.github.slice(0, 20);
  const j = openJournal(null, 'cut', { env: s.env });
  addStale(j, { id: 'mn_20261214_aaaaaa', statement: padded(68) }, ['gone'], () => new Date());
  j.save();
  const id = /mn_\d{8}_[0-9a-f]{6}/.exec(s.tool('remember', { statement: 'Keep commits small.', scope: { global: true }, source: { who: 'user' } }).content[0].text)[0];
  s.tool('report_violation', { id, evidence: padded(128) });
  s.tool('retire', { id, reason: padded(138) });
  s.keptNowhere({ fragment });
});

test('old session notes are deleted at session start, also without a store', () => {
  for (const withStore of [false, true]) {
    const s = session();
    if (withStore) s.tool('remember', { statement: 'Keep commits small.', scope: { global: true }, source: { who: 'user' } });
    const dirs = [path.join(s.data, 'state', 'sessions'), ...(withStore ? [path.join(s.root, '.mnemos', 'state', 'sessions')] : [])];
    const files = dirs.flatMap((dir) => {
      fs.mkdirSync(dir, { recursive: true });
      return [['old.json', 15], ['recent.json', 13]].map(([name, days]) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, '{"version":1}');
        const then = new Date(Date.now() - days * 86400000);
        fs.utimesSync(file, then, then);
        return file;
      });
    });
    s.ev('SessionStart', { source: 'startup' });
    for (const f of files) assert.equal(fs.existsSync(f), f.endsWith('recent.json'), `${withStore ? 'with' : 'without'} store: ${path.basename(f)}`);
    if (!withStore) assert.ok(!fs.existsSync(path.join(s.root, '.mnemos')), 'nothing is created in the project');
  }
});
