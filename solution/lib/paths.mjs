// Path handling for Mnemos: project root, store location, and project-relative paths.
// Works on Windows, macOS and Linux. Stored paths are always POSIX-style and relative
// to the project root, so a memory written on Windows matches on macOS and back.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const STORE_DIRNAME = '.mnemos';

// The plugin's own folder (solution/), found from this file: lib/paths.mjs -> ..
export const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The path module that matches a platform, so tests can exercise Windows rules anywhere. */
export function pathFor(platform = process.platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** Default file systems on Windows and macOS are case-insensitive. */
export function isCaseInsensitive(platform = process.platform) {
  return platform === 'win32' || platform === 'darwin';
}

export function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

/** True for `/x`, `C:\x`, `C:/x`, `\\server\share`: absolute on any platform. */
export function looksAbsolute(p) {
  const s = String(p);
  return s.startsWith('/') || s.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(s);
}

/** Is `child` the same as, or inside, `parent`? Case-insensitive where the platform is. */
export function isInside(child, parent, platform = process.platform) {
  const P = pathFor(platform);
  let c = P.resolve(child);
  let p = P.resolve(parent);
  if (isCaseInsensitive(platform)) { c = c.toLowerCase(); p = p.toLowerCase(); }
  const rel = P.relative(p, c);
  return rel === '' || (!rel.startsWith('..') && !P.isAbsolute(rel));
}

// File-system probes, replaceable in tests.
const realProbe = {
  exists: (p) => fs.existsSync(p),
  isDir: (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
};

/** Walks from `start` up to the file-system root (or `stopAt`, inclusive); returns the first dir where test() holds. */
function findUp(start, test, { P, stopAt = null, platform }) {
  let dir = start;
  for (;;) {
    if (test(dir)) return dir;
    if (stopAt && samePath(dir, stopAt, platform)) return null;
    const parent = P.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function samePath(a, b, platform) {
  return isCaseInsensitive(platform) ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Finds the project root, the same way for the memory engine, the MCP server and every hook,
 * so launching Claude Code from a subfolder never creates a second store.
 *
 * The starting folder is an explicit projectDir, else CLAUDE_PROJECT_DIR (the folder Claude Code
 * was launched in: it is NOT the repo root when launched from a subfolder), else the cwd. Then:
 *   1. the nearest folder at or above it that already holds .mnemos/  -> "existing_store"
 *      (searched no higher than the git root, and never the home folder or a drive root);
 *   2. else the git repository root (a .git folder, or a .git file in worktrees/submodules) -> "git_root";
 *   3. else the starting folder                                        -> "launch_dir".
 * Returns { root, via, start }.
 */
export function resolveProjectRootInfo({
  projectDir, env = process.env, cwd = process.cwd(), platform = process.platform,
  probe = realProbe, homeDir = os.homedir(),
} = {}) {
  const P = pathFor(platform);
  const start = P.resolve(projectDir || env.CLAUDE_PROJECT_DIR || cwd);
  const home = homeDir ? P.resolve(homeDir) : null;

  const gitRoot = findUp(start, (d) => probe.exists(P.join(d, '.git')), { P, platform });

  const isFsRoot = (d) => P.dirname(d) === d;
  const isHome = (d) => home !== null && samePath(d, home, platform);
  const storeRoot = findUp(
    start,
    (d) => !isFsRoot(d) && !isHome(d) && probe.isDir(P.join(d, STORE_DIRNAME)),
    { P, platform, stopAt: gitRoot },
  );

  if (storeRoot) return { root: storeRoot, via: 'existing_store', start };
  if (gitRoot) return { root: gitRoot, via: 'git_root', start };
  return { root: start, via: 'launch_dir', start };
}

/** The project root as a path; see resolveProjectRootInfo for the rules. */
export function resolveProjectRoot(opts = {}) {
  return resolveProjectRootInfo(opts).root;
}

/**
 * Where a project's memories live: <project>/.mnemos. Refuses any location inside the plugin
 * installation (this plugin's folder or CLAUDE_PLUGIN_ROOT): that folder is replaced on every
 * plugin update, and project knowledge doesn't belong to the plugin.
 */
export function storeDirFor(projectRoot, { env = process.env, platform = process.platform, pluginDir = PLUGIN_DIR } = {}) {
  const P = pathFor(platform);
  const dir = P.join(projectRoot, STORE_DIRNAME);
  const forbidden = [pluginDir, env.CLAUDE_PLUGIN_ROOT].filter(Boolean);
  for (const f of forbidden) {
    if (isInside(dir, f, platform)) {
      throw new Error(`Mnemos refuses to keep project memories inside the plugin installation (${f}). Run it from a project folder.`);
    }
  }
  return dir;
}

/**
 * A path as Mnemos stores and matches it: POSIX separators, relative to the project root,
 * no leading `./`. Returns null for paths outside the project.
 */
export function toProjectRelative(p, projectRoot, platform = process.platform) {
  if (p === undefined || p === null || p === '') return null;
  const P = pathFor(platform);
  const raw = String(p);
  let rel;
  if (looksAbsolute(raw)) {
    if (!isInside(raw, projectRoot, platform)) return null;
    // Slice instead of P.relative: on case-insensitive systems the two may differ in case only.
    const rootAbs = P.resolve(projectRoot);
    const fileAbs = P.resolve(raw);
    rel = fileAbs.slice(rootAbs.length).replace(/^[\\/]+/, '');
  } else {
    rel = P.normalize(raw);
  }
  rel = toPosix(rel).replace(/^(\.\/)+/, '');
  if (rel === '' || rel === '.') return '.';
  if (rel === '..' || rel.startsWith('../')) return null;
  return rel;
}

/**
 * Checks a path or glob given by Claude for storage: must be relative to the project, must not
 * climb out of it. Returns the normalised POSIX form, or throws with a reason Claude can act on.
 */
export function normalizeRelativePattern(pattern, what = 'path') {
  if (typeof pattern !== 'string' || pattern.trim() === '') throw new Error(`${what} must be a non-empty string`);
  let s = toPosix(pattern.trim());
  if (/^[A-Za-z]:\//.test(s) || s.startsWith('//')) throw new Error(`${what} "${pattern}" must be relative to the project root, not absolute`);
  // A leading "/" means "at the project root" in rule globs; keep it, it isn't a filesystem root here.
  const anchored = s.startsWith('/');
  s = s.replace(/^\/+/, '').replace(/^(\.\/)+/, '').replace(/\/{2,}/g, '/');
  if (s === '') throw new Error(`${what} "${pattern}" is empty after normalising`);
  if (s.split('/').includes('..')) throw new Error(`${what} "${pattern}" must not contain ".." segments`);
  return anchored ? `/${s}` : s;
}
