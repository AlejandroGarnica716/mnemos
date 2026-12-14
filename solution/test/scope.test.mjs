import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globToRegExp, pathMatches, commandFamily, commandMatches, commandSegments, commandFamilies, shellWriteTargets, textMentionsCommand, taskMatches, scopeApplies } from '../lib/scope.mjs';

const m = (glob, p) => globToRegExp(glob).test(p);

test('globs follow the .claude/rules conventions', () => {
  assert.ok(m('special/**', 'special/a.txt'));
  assert.ok(m('special/**', 'special/x/y.txt'));
  assert.ok(!m('special/**', 'other/special/a.txt'));
  assert.ok(m('*.md', 'README.md'));
  assert.ok(m('*.md', 'docs/guide.md'));
  assert.ok(m('/*.md', 'README.md'));
  assert.ok(!m('/*.md', 'docs/guide.md'));
  assert.ok(m('src/**/*.{ts,tsx}', 'src/a.ts'));
  assert.ok(m('src/**/*.{ts,tsx}', 'src/x/b.tsx'));
  assert.ok(!m('src/**/*.{ts,tsx}', 'src/a.js'));
  assert.ok(m('**/.portalconfig/**', 'site/.portalconfig/manifest.yml'));
  assert.ok(m('**/.portalconfig/**', '.portalconfig/manifest.yml'));
  assert.ok(m('db/migrations/', 'db/migrations/001.sql'));
  assert.ok(m('file?.txt', 'file1.txt'));
  assert.ok(!m('file?.txt', 'file10.txt'));
});

test('path matching takes absolute Windows paths from hooks', () => {
  const opts = { projectRoot: 'C:\\work\\portal', platform: 'win32' };
  assert.ok(pathMatches(['site/web-templates/**'], 'C:\\work\\portal\\site\\web-templates\\Header.html', opts));
  assert.ok(pathMatches(['site/web-templates/**'], 'c:\\WORK\\portal\\Site\\Web-Templates\\x.html', opts));
  assert.ok(!pathMatches(['site/web-templates/**'], 'C:\\work\\portal\\flows\\a.json', opts));
  assert.ok(!pathMatches(['site/**'], 'C:\\elsewhere\\site\\a.html', opts));
  assert.ok(!pathMatches(['site/**'], '/work/portal/Site/a.html', { projectRoot: '/work/portal', platform: 'linux' }));
});

test('command families stop at the first argument', () => {
  assert.equal(commandFamily('pac pages upload --path ./site --modelVersion 2'), 'pac pages upload');
  assert.equal(commandFamily('PAC Pages List'), 'pac pages list');
  assert.equal(commandFamily('C:\\tools\\pac.exe auth list'), 'pac auth list');
  assert.equal(commandFamily('/usr/local/bin/pac auth create --name dev'), 'pac auth create');
  assert.equal(commandFamily('FOO=1 BAR=2 npm run build -- --watch'), 'npm run build');
  assert.equal(commandFamily('node fail.mjs'), 'node');
  assert.equal(commandFamily('git commit -m "x"'), 'git commit');
  assert.equal(commandFamily('npm test && npm run lint'), 'npm test');
  assert.equal(commandFamily('sudo apt install jq'), 'apt install jq');
  assert.equal(commandFamily(''), '');
  assert.equal(commandFamily('--flag-only'), '');
  assert.equal(commandFamily('"C:\\Program Files\\tool\\pac.exe" pages list'), 'pac pages list');
});

test('a family matches itself and its subcommands, not siblings', () => {
  assert.ok(commandMatches(['pac pages'], 'pac pages upload --path x'));
  assert.ok(commandMatches(['pac pages upload'], 'pac pages upload --path x'));
  assert.ok(!commandMatches(['pac pages upload'], 'pac pages list'));
  assert.ok(!commandMatches(['pac pages upload'], 'pac pages'));
  assert.ok(!commandMatches(['npm'], 'npx vitest'));
});

test('tasks match whole words only', () => {
  assert.ok(taskMatches(['deploy'], 'Please deploy the site'));
  assert.ok(taskMatches(['solution export'], 'do a Solution  export now'));
  assert.ok(!taskMatches(['deploy'], 'the redeployment failed'));
});

test('scopeApplies: global, or any matching dimension', () => {
  const scope = { global: false, paths: ['site/**'], commands: ['pac pages upload'], tasks: ['deploy'] };
  assert.ok(scopeApplies({ ...scope, global: true }, {}));
  assert.ok(scopeApplies(scope, { path: 'site/a.html' }));
  assert.ok(scopeApplies(scope, { command: 'pac pages upload --path site' }));
  assert.ok(scopeApplies(scope, { text: 'deploy it' }));
  assert.ok(!scopeApplies(scope, { path: 'flows/a.json', command: 'pac solution export', text: 'export the solution' }));
});

test('a shell line is split into its commands, respecting quotes', () => {
  assert.deepEqual(commandSegments('cd site && pac pages upload --path . | tee log.txt'), ['cd site', 'pac pages upload --path .', 'tee log.txt']);
  assert.deepEqual(commandSegments('echo "a; b && c" ; ls'), ['echo "a; b && c"', 'ls']);
  assert.deepEqual(commandSegments('(cd site; pac pages list)'), ['cd site', 'pac pages list']);
  assert.deepEqual(commandFamilies('pac auth select --index 2 && pac solution import --path x.zip'), ['pac auth select', 'pac solution import']);
});

test('a command family matches anywhere in a chain', () => {
  assert.ok(commandMatches(['pac pages upload'], 'cd site && pac pages upload --path .'));
  assert.ok(commandMatches(['pac auth'], 'pac auth create --environment x'));
  assert.ok(!commandMatches(['pac pages upload'], 'echo "pac pages upload"'), 'a quoted mention is not running it');
  assert.ok(textMentionsCommand(['pac pages upload'], 'then run pac pages upload for me'));
  assert.ok(!textMentionsCommand(['node'], 'add a node to the list'), 'everyday words are not commands in prose');
  assert.ok(!textMentionsCommand(['make'], 'make sure it works'));
  assert.ok(textMentionsCommand(['pac'], 'Log in with pac to the dev environment'), 'a one-word program name');
  assert.ok(textMentionsCommand(['npm'], 'why does npm fail?'));
  assert.ok(!textMentionsCommand(['pac'], 'update the package and the pacman config'), 'whole words only');
  assert.ok(textMentionsCommand(['make build'], 'run make build'), 'multi-word families always count');
});

test('task words match their forms but not other words that contain them', () => {
  assert.ok(taskMatches(['deploy'], 'Deploying tonight'));
  assert.ok(taskMatches(['deploy'], 'the deployment failed'));
  assert.ok(taskMatches(['release'], 'we are releasing'));
  assert.ok(taskMatches(['migrate'], 'the migration script'));
  assert.ok(taskMatches(['solution export'], 'do a solution export now'));
  assert.ok(!taskMatches(['deploy'], 'redeploy the flow'));
  assert.ok(!taskMatches(['deploy'], 'is it deployable?'));
  assert.ok(!taskMatches(['test'], 'the latest build'));
});

test('shell write targets: redirections, tee, sed -i, file commands, PowerShell writers; not reads', () => {
  const t = (cmd) => shellWriteTargets(cmd).map((x) => (x.cwd ? `${x.cwd}/${x.path}` : x.path));
  assert.deepEqual(t('echo x > a.txt'), ['a.txt']);
  assert.deepEqual(t('echo x >> logs/a.txt 2>&1'), ['logs/a.txt']);
  assert.deepEqual(t('npm test 2> err.log'), ['err.log']);
  assert.deepEqual(t('cat a | tee -a out/b.txt'), ['out/b.txt']);
  assert.deepEqual(t("sed -i 's/a/b/' cfg/x.yml"), ['cfg/x.yml']);
  assert.deepEqual(t('rm -rf dist build'), ['dist', 'build']);
  assert.deepEqual(t('cp src/a.yml cfg/a.yml'), ['cfg/a.yml']);
  assert.deepEqual(t('cd cfg && rm x.yml'), ['cfg/x.yml']);
  assert.deepEqual(t('Set-Content -Path cfg\\x.yml -Value "y"'), ['cfg\\x.yml']);
  assert.deepEqual(t('Remove-Item cfg/x.yml -Force'), ['cfg/x.yml']);
  assert.deepEqual(t('git checkout -- cfg/x.yml'), ['cfg/x.yml']);
  for (const read of ['cat cfg/x.yml', 'grep -r a cfg', 'sed -n 1p cfg/x.yml', 'ls > /dev/null', 'cmd 2>&1', 'Get-Content cfg/x.yml']) assert.deepEqual(t(read), [], read);
});

test('redirections with & are not command separators', () => {
  assert.deepEqual(commandSegments('./bin/pac auth list 2>&1; npm test >&2'), ['./bin/pac auth list 2>&1', 'npm test >&2']);
  assert.deepEqual(commandSegments('build &> out.log && deploy'), ['build &> out.log', 'deploy']);
  assert.deepEqual(commandSegments('server & client'), ['server', 'client']);
});
