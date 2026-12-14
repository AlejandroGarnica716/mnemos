// Finds the git executable on PATH, and nowhere else. Windows searches the working folder before
// PATH when a program is started by name, so `git` alone would run a git.exe someone put in the
// project. Mnemos always starts git by the absolute path found here.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WINDOWS = process.platform === 'win32';
// An absolute path that doesn't depend on the current drive or folder.
const isFullPath = (d) => (WINDOWS ? /^(?:[A-Za-z]:[\\/]|\\\\)/.test(d) : d.startsWith('/'));

function isInside(dir, root) {
  const rel = path.relative(root, dir);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * The absolute path of git, or null. Relative PATH entries (".", "bin") are skipped, and so are
 * folders inside the project `root` (unless the root is the home folder or a drive root, where
 * a user's own install can legitimately live).
 */
export function findGit({ env = process.env, root = null } = {}) {
  const key = WINDOWS ? Object.keys(env).find((k) => k.toUpperCase() === 'PATH') : 'PATH';
  const tooWide = root && (path.resolve(root) === path.resolve(os.homedir()) || path.dirname(path.resolve(root)) === path.resolve(root));
  for (const entry of String(env[key] ?? '').split(path.delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    if (!isFullPath(dir) || (root && !tooWide && isInside(dir, root))) continue;
    const file = path.join(dir, WINDOWS ? 'git.exe' : 'git');
    try {
      if (!fs.statSync(file).isFile()) continue;
      if (!WINDOWS) fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch { /* not here */ }
  }
  return null;
}
