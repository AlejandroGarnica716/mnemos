import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toProjectRelative, isInside, storeDirFor, normalizeRelativePattern, resolveProjectRoot, resolveProjectRootInfo } from '../lib/paths.mjs';

test('Windows paths become POSIX, project-relative, case-insensitive', () => {
  assert.equal(toProjectRelative('C:\\proj\\site\\web-templates\\Header.html', 'C:\\proj', 'win32'), 'site/web-templates/Header.html');
  assert.equal(toProjectRelative('c:/PROJ/site/a.txt', 'C:\\proj', 'win32'), 'site/a.txt');
  assert.equal(toProjectRelative('.\\site\\a.txt', 'C:\\proj', 'win32'), 'site/a.txt');
  assert.equal(toProjectRelative('D:\\other\\a.txt', 'C:\\proj', 'win32'), null);
  assert.equal(toProjectRelative('C:\\project-two\\a.txt', 'C:\\proj', 'win32'), null);
});

test('POSIX paths: relative, outside, case-sensitive on Linux', () => {
  assert.equal(toProjectRelative('/home/u/proj/src/a.ts', '/home/u/proj', 'linux'), 'src/a.ts');
  assert.equal(toProjectRelative('./src/a.ts', '/home/u/proj', 'linux'), 'src/a.ts');
  assert.equal(toProjectRelative('../x', '/home/u/proj', 'linux'), null);
  assert.equal(toProjectRelative('/home/u/PROJ/a', '/home/u/proj', 'linux'), null);
  assert.equal(toProjectRelative('/Users/u/PROJ/a', '/Users/u/proj', 'darwin'), 'a');
});

test('isInside handles prefixes that are not parents', () => {
  assert.equal(isInside('/a/bc', '/a/b', 'linux'), false);
  assert.equal(isInside('/a/b/c', '/a/b', 'linux'), true);
  assert.equal(isInside('C:\\A\\B\\c', 'c:\\a\\b', 'win32'), true);
});

test('the store never goes inside the plugin installation', () => {
  assert.throws(() => storeDirFor('/plugins/mnemos', { env: {}, platform: 'linux', pluginDir: '/plugins/mnemos' }), /plugin installation/);
  assert.throws(() => storeDirFor('/cache/mnemos/1.0/sub', { env: { CLAUDE_PLUGIN_ROOT: '/cache/mnemos/1.0' }, platform: 'linux', pluginDir: '/x' }), /plugin installation/);
  assert.throws(() => storeDirFor('C:\\Plugins\\Mnemos', { env: {}, platform: 'win32', pluginDir: 'c:\\plugins\\mnemos' }), /plugin installation/);
  assert.equal(storeDirFor('/work/app', { env: { CLAUDE_PLUGIN_ROOT: '/cache/mnemos/1.0' }, platform: 'linux', pluginDir: '/x' }), '/work/app/.mnemos');
});

// A fake file system: a set of existing paths, with directories marked by a trailing "/".
function fakeProbe(entries, platform = 'linux') {
  const norm = (p) => (platform === 'win32' ? p.toLowerCase() : p);
  const set = new Set(entries.map(norm));
  return {
    exists: (p) => set.has(norm(p)) || set.has(norm(`${p}/`)) || set.has(norm(`${p}\\`)),
    isDir: (p) => set.has(norm(`${p}/`)) || set.has(norm(`${p}\\`)),
  };
}
const none = fakeProbe([]);

test('the start folder comes from the argument, then CLAUDE_PROJECT_DIR, then cwd', () => {
  const o = { platform: 'linux', probe: none, homeDir: '/home/u' };
  assert.equal(resolveProjectRoot({ ...o, projectDir: '/a', env: { CLAUDE_PROJECT_DIR: '/b' }, cwd: '/c' }), '/a');
  assert.equal(resolveProjectRoot({ ...o, env: { CLAUDE_PROJECT_DIR: '/b' }, cwd: '/c' }), '/b');
  assert.equal(resolveProjectRoot({ ...o, env: {}, cwd: '/c' }), '/c');
});

test('root rule 1: the nearest existing .mnemos/ wins, even launched from a subfolder', () => {
  const probe = fakeProbe(['/work/app/.git/', '/work/app/.mnemos/', '/work/app/packages/web/.mnemos/']);
  const o = { platform: 'linux', probe, homeDir: '/home/u', env: {} };
  assert.deepEqual(resolveProjectRootInfo({ ...o, projectDir: '/work/app/src/deep' }), { root: '/work/app', via: 'existing_store', start: '/work/app/src/deep' });
  assert.equal(resolveProjectRoot({ ...o, projectDir: '/work/app/packages/web/src' }), '/work/app/packages/web');
});

test('root rule 2: no store yet -> the git root, also for worktrees (.git file)', () => {
  const o = { platform: 'linux', homeDir: '/home/u', env: {} };
  assert.deepEqual(resolveProjectRootInfo({ ...o, probe: fakeProbe(['/work/app/.git/']), projectDir: '/work/app/site/web-templates' }),
    { root: '/work/app', via: 'git_root', start: '/work/app/site/web-templates' });
  assert.equal(resolveProjectRoot({ ...o, probe: fakeProbe(['/work/wt/.git']), projectDir: '/work/wt/sub' }), '/work/wt');
});

test('root rule 3: no store, no git -> the launch folder', () => {
  assert.deepEqual(resolveProjectRootInfo({ platform: 'linux', probe: none, homeDir: '/home/u', env: { CLAUDE_PROJECT_DIR: '/tmp/scratch/sub' } }),
    { root: '/tmp/scratch/sub', via: 'launch_dir', start: '/tmp/scratch/sub' });
});

test('a .mnemos/ above the git root, in the home folder or at a drive root is ignored', () => {
  const o = { platform: 'linux', homeDir: '/home/u', env: {} };
  assert.equal(resolveProjectRoot({ ...o, probe: fakeProbe(['/work/.mnemos/', '/work/app/.git/']), projectDir: '/work/app/src' }), '/work/app');
  assert.equal(resolveProjectRoot({ ...o, probe: fakeProbe(['/home/u/.mnemos/']), projectDir: '/home/u/notes/today' }), '/home/u/notes/today');
  assert.equal(resolveProjectRoot({ ...o, probe: fakeProbe(['/.mnemos/']), projectDir: '/srv/x' }), '/srv/x');
});

test('root resolution on Windows paths, case-insensitive', () => {
  const probe = fakeProbe(['C:\\Work\\Portal\\.git\\', 'C:\\Work\\Portal\\.mnemos\\'], 'win32');
  assert.deepEqual(resolveProjectRootInfo({ platform: 'win32', probe, homeDir: 'C:\\Users\\u', env: { CLAUDE_PROJECT_DIR: 'c:\\work\\portal\\site\\web-templates' } }),
    { root: 'c:\\work\\portal', via: 'existing_store', start: 'c:\\work\\portal\\site\\web-templates' });
});

test('stored patterns must stay inside the project', () => {
  assert.equal(normalizeRelativePattern('site\\web-templates\\**'), 'site/web-templates/**');
  assert.equal(normalizeRelativePattern('./src//a'), 'src/a');
  assert.equal(normalizeRelativePattern('/*.md'), '/*.md');
  assert.throws(() => normalizeRelativePattern('C:\\proj\\a'), /relative/);
  assert.throws(() => normalizeRelativePattern('src/../../etc'), /\.\./);
  assert.throws(() => normalizeRelativePattern(''), /non-empty/);
});
