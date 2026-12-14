// Scopes: where a memory applies. Path globs, command families and task keywords, all matched
// deterministically (hooks observe, they don't interpret).

import { containsSecret } from './redact.mjs';
import { isCaseInsensitive, normalizeRelativePattern, toProjectRelative } from './paths.mjs';

// ---------------------------------------------------------------- globs

const globCache = new Map();

/**
 * Glob -> RegExp, with the same conventions as Claude Code's `.claude/rules` paths:
 *   `**` any depth, `*` within one segment, `?` one character, `{a,b}` alternatives;
 *   a pattern with no "/" matches at any depth (`*.md`); a leading "/" anchors it to the root;
 *   a trailing "/" means everything under that folder.
 */
export function globToRegExp(glob, { caseInsensitive = false } = {}) {
  const key = `${caseInsensitive}:${glob}`;
  if (globCache.has(key)) return globCache.get(key);
  let g = normalizeRelativePattern(glob, 'glob');
  if (g.startsWith('/')) g = g.slice(1);
  else if (!g.includes('/')) g = `**/${g}`;
  if (g.endsWith('/')) g += '**';

  let re = '';
  let inBraces = 0;
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        const atSegmentStart = i === 0 || g[i - 1] === '/';
        i++;
        if (g[i + 1] === '/' && atSegmentStart) { re += '(?:.*/)?'; i++; } // "**/" = zero or more folders
        else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') { inBraces++; re += '(?:'; }
    else if (c === '}' && inBraces) { inBraces--; re += ')'; }
    else if (c === ',' && inBraces) re += '|';
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  const out = new RegExp(`^${re}$`, caseInsensitive ? 'i' : '');
  globCache.set(key, out);
  return out;
}

/** Does a path (absolute or relative, any separator) fall under one of the globs? */
export function pathMatches(globs, filePath, { projectRoot, platform = process.platform } = {}) {
  const rel = projectRoot ? toProjectRelative(filePath, projectRoot, platform) : String(filePath).replace(/\\/g, '/');
  if (!rel || rel === '.') return false;
  const ci = isCaseInsensitive(platform);
  return (globs || []).some((g) => globToRegExp(g, { caseInsensitive: ci }).test(rel));
}

// ---------------------------------------------------------------- command families

const MAX_FAMILY_TOKENS = 3;

// After one of these words, what follows is as likely a secret as a subcommand: the family ends.
const CREDENTIAL_WORDS = new Set(['login', 'logon', 'signin', 'sign-in', 'unlock', 'password', 'passwd', 'token', 'secret', 'secrets', 'apikey', 'api-key', 'credential', 'credentials', 'key', 'keys']);
// After "auth", only known subcommands are kept.
const AUTH_SUBCOMMANDS = new Set(['login', 'logout', 'create', 'list', 'select', 'status', 'clear', 'delete', 'refresh', 'switch', 'setup', 'setup-git', 'token', 'add', 'remove', 'who', 'update', 'name']);

/** Could this word be a value rather than a subcommand? `after` is the word before it. */
function looksLikeValue(word, after, depth) {
  const prev = after.toLowerCase();
  if (depth >= 2 && CREDENTIAL_WORDS.has(prev)) return true;
  if (depth >= 2 && prev === 'auth' && !AUTH_SUBCOMMANDS.has(word.toLowerCase())) return true;
  if (!/^[A-Za-z0-9_:-]+$/.test(word)) return true; // $VAR, symbols: not a subcommand
  if (prev !== 'run' && word.length >= 6 && /\d/.test(word)) return true; // "npm run e2e-v2" stays
  return containsSecret(word);
}

/**
 * The "family" of a shell command: the program and its subcommands, up to the first argument.
 *   `pac pages upload --path ./site`  -> `pac pages upload`
 *   `FOO=1 npm run build -- --watch`  -> `npm run build`
 *   `C:\tools\pac.exe auth list`      -> `pac auth list`
 *   `node fail.mjs`                   -> `node`
 * Only the first command of a chain (&&, ||, ;, |) counts. The family is stored, so it ends at
 * anything that could be a value: see looksLikeValue. A plain word given as a positional argument
 * to a command this doesn't recognise can still be taken for a subcommand.
 */
export function commandFamily(command) {
  if (typeof command !== 'string') return '';
  const first = command.trim().split(/\s*(?:&&|\|\||;|\|)\s*/)[0] || '';
  const tokens = first.match(/"[^"]*"|'[^']*'|\S+/g) || [];
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++; // FOO=bar prefixes
  if (tokens[i] === 'sudo' || tokens[i] === 'exec') i++;
  const family = [];
  for (; i < tokens.length && family.length < MAX_FAMILY_TOKENS; i++) {
    const t = tokens[i];
    if (family.length === 0) {
      if (/^[-"'@+$]/.test(t) && !/^["'][^"']*[\\/]/.test(t)) break; // a flag or variable is not a program
      if (t.includes('=') || containsSecret(t)) break;
      const program = t.replace(/^["']|["']$/g, '').split(/[\\/]/).pop().replace(/\.(exe|cmd|bat|ps1)$/i, '');
      if (!program) break;
      family.push(program.toLowerCase());
      continue;
    }
    // An argument, not a subcommand: flags, quoted values, paths, files, assignments, numbers.
    if (/^[-"'@+]/.test(t) || /[\\/.=]/.test(t) || /^\d+$/.test(t)) break;
    if (looksLikeValue(t, family[family.length - 1], family.length)) break;
    family.push(t.toLowerCase());
  }
  return family.join(' ');
}

/** Normalises a family given by Claude ("Pac Pages Upload --path x" -> "pac pages upload"). */
export function normalizeFamily(family) {
  const f = commandFamily(String(family || ''));
  if (!f) throw new Error(`command "${family}" has no program name`);
  return f;
}

/**
 * The separate commands of a shell line: `cd site && pac pages upload --path . | tee log`
 * -> ["cd site", "pac pages upload --path .", "tee log"]. Quotes are respected, so a ";" inside
 * a quoted argument doesn't split. Subshell parentheses and braces are dropped.
 */
export function commandSegments(command) {
  if (typeof command !== 'string') return [];
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) { cur += c; if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    const two = command.slice(i, i + 2);
    if (two === '&&' || two === '||') { out.push(cur); cur = ''; i++; continue; }
    // "&" in redirections (2>&1, >&2, &>file) is not a separator.
    if (c === '&' && (command[i - 1] === '>' || command[i + 1] === '>' || /\d/.test(command[i + 1] || '') && command[i - 1] === '>')) { cur += c; continue; }
    if (c === ';' || c === '|' || c === '\n' || c === '&') { out.push(cur); cur = ''; continue; }
    if ((c === '(' || c === ')' || c === '{' || c === '}') && !cur.trim()) continue;
    cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim().replace(/^[({]\s*|\s*[)}]$/g, '')).filter(Boolean);
}

/** The family of every command in a shell line (see commandSegments). */
export function commandFamilies(command) {
  return [...new Set(commandSegments(command).map(commandFamily).filter(Boolean))];
}

/** Does any command of the line belong to one of the families? A family matches itself and anything longer. */
export function commandMatches(families, command) {
  const fams = commandFamilies(command);
  return fams.some((fam) => (families || []).some((f) => fam === f || fam.startsWith(`${f} `)));
}

// Program names that are also everyday English words: in a sentence they rarely mean the program
// ("add a node", "make sure", "find the bug"), so a one-word family made of one of these never
// matches prose. Multi-word families ("make build") and real commands still match.
const PROSE_WORDS = new Set(`
  node make find sort test time date cat less more man open kill top free watch which type echo read set go
  env file head tail cut join split patch diff code start copy move del dir cd ls ps run call exit shift wait
  sleep yes true false print tree touch link install build deploy serve help info list show view edit new
  host ping trace clear history alias source export import format check update upgrade clean init get put
`.trim().split(/\s+/));

/**
 * Does the text name one of the families as words? "then run pac pages upload", "log in with pac".
 * A one-word family counts only if it isn't an everyday word (see PROSE_WORDS) and has 2+ letters.
 */
export function textMentionsCommand(families, text) {
  const hay = ` ${String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ')} `;
  return (families || []).some((f) => {
    const words = f.replace(/[^a-z0-9]+/g, ' ').trim();
    if (!words) return false;
    if (!words.includes(' ') && (words.length < 2 || PROSE_WORDS.has(words))) return false;
    return hay.includes(` ${words} `);
  });
}

// ---------------------------------------------------------------- paths a shell command writes to

const tokenize = (s) => (s.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((t) => t.replace(/^["']|["']$/g, ''));
const isFlag = (t) => /^-/.test(t);

// Programs whose plain arguments are all files they change (or remove).
const WRITES_ALL_ARGS = new Set(['rm', 'rmdir', 'touch', 'mkdir', 'truncate', 'unlink', 'chmod', 'chown', 'mv', 'shred',
  'del', 'erase', 'rd', 'remove-item', 'ri', 'new-item', 'ni', 'clear-content', 'clc', 'move-item', 'mi', 'rename-item', 'rni']);
// Programs whose last plain argument is the file they write.
const WRITES_LAST_ARG = new Set(['cp', 'install', 'ln', 'rsync', 'scp', 'copy', 'copy-item', 'cpi', 'xcopy', 'robocopy']);
// PowerShell cmdlets that write their -Path / first plain argument; -Value / -Encoding values are not paths.
const PS_WRITERS = new Set(['set-content', 'sc', 'add-content', 'ac', 'out-file']);
const PS_VALUE_FLAGS = /^-(value|encoding|itemtype|type|force|nonewline|append|inputobject)$/i;

/**
 * Files a shell line would change, as written (relative to `cwd`, which follows `cd` inside the
 * line). Deliberately simple: redirections, tee, sed -i, the usual file commands and PowerShell
 * writers. Used to stop a blocked edit from being made through Bash instead; reading is never
 * counted as writing.
 */
export function shellWriteTargets(command, { cwd = '' } = {}) {
  const targets = [];
  let dir = cwd;
  const add = (p) => { if (p && !/^(\/dev\/null|nul|\$null|&\d)$/i.test(p)) targets.push({ path: p, cwd: dir }); };
  for (const seg of commandSegments(command)) {
    // Redirections: > file, >> file, 2> file (not >&2).
    for (const m of seg.matchAll(/(?:^|[^<>&\d])\d?>>?\s*(?!&)("[^"]*"|'[^']*'|[^\s;|&<>]+)/g)) add(m[1].replace(/^["']|["']$/g, ''));
    const toks = tokenize(seg.replace(/\d?>>?\s*(?!&)("[^"]*"|'[^']*'|[^\s;|&<>]+)/g, ' '));
    let i = 0;
    while (i < toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[i])) i++;
    if (toks[i] === 'sudo') i++;
    const prog = (toks[i] || '').split(/[\\/]/).pop().replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
    const args = toks.slice(i + 1);
    const plain = args.filter((t) => !isFlag(t));
    if (prog === 'cd' || prog === 'set-location' || prog === 'pushd') { if (plain[0]) dir = joinRel(dir, plain[0]); continue; }
    if (prog === 'tee') plain.forEach(add);
    else if (prog === 'sed' && args.some((t) => /^-[a-z]*i/.test(t) || t === '--in-place')) plain.slice(1).forEach(add);
    else if (WRITES_ALL_ARGS.has(prog)) plain.forEach(add);
    else if (WRITES_LAST_ARG.has(prog) && plain.length >= 2) add(plain[plain.length - 1]);
    else if (PS_WRITERS.has(prog)) {
      for (let k = 0; k < args.length; k++) {
        if (/^-(path|literalpath|filepath)$/i.test(args[k])) { add(args[k + 1]); k++; } else if (PS_VALUE_FLAGS.test(args[k])) k++;
        else if (!isFlag(args[k])) { add(args[k]); break; }
      }
    } else if (prog === 'git' && ['checkout', 'restore', 'rm', 'mv'].includes(plain[0])) {
      const dd = args.indexOf('--');
      (dd >= 0 ? args.slice(dd + 1) : plain.slice(1)).filter((t) => !isFlag(t) && /[\\/.]/.test(t)).forEach(add);
    }
  }
  return targets;
}

function joinRel(dir, p) {
  if (/^([A-Za-z]:[\\/]|[\\/])/.test(p)) return p;
  return dir ? `${dir.replace(/[\\/]+$/, '')}/${p}` : p;
}

// ---------------------------------------------------------------- tasks

export function normalizeTask(task) {
  const t = String(task || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!t) throw new Error('task keyword must be a non-empty string');
  if (t.length > 40) throw new Error(`task keyword "${task}" is longer than 40 characters`);
  return t;
}

// Word endings that keep the meaning of a task word: deploy -> deploys, deployed, deploying,
// deployment, deployer. A word that merely contains it does not count ("redeploy", "deployable").
const TASK_SUFFIX = '(?:s|es|ed|d|ing|ment|ments|er|ers|ion|ions)?';
const taskReCache = new Map();
function taskRegExp(task) {
  if (!taskReCache.has(task)) {
    const words = task.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    // A final "e" may drop before -ing/-ion ("release" -> "releasing", "migrate" -> "migration").
    const body = words.map((w, i) => (i === words.length - 1 && w.endsWith('e') && w.length > 3
      ? `${w.slice(0, -1)}(?:e${TASK_SUFFIX}|ing|ion|ions)`
      : `${w}${i === words.length - 1 ? TASK_SUFFIX : ''}`)).join('[^a-z0-9]+');
    taskReCache.set(task, words.length ? new RegExp(`(?:^|[^a-z0-9])${body}(?![a-z0-9])`) : null);
  }
  return taskReCache.get(task);
}

/** Does the text mention one of the task keywords as words ("deploying" yes, "redeploy" no)? */
export function taskMatches(tasks, text) {
  const hay = String(text || '').toLowerCase();
  return (tasks || []).some((t) => taskRegExp(t)?.test(hay));
}

// ---------------------------------------------------------------- whole scope

/**
 * Does a memory's scope apply to this moment? `at` may hold a path, a command and/or text.
 * A global memory applies everywhere; otherwise any matching dimension is enough.
 */
export function scopeApplies(scope, at = {}, opts = {}) {
  if (!scope) return false;
  if (scope.global) return true;
  if (at.path && pathMatches(scope.paths, at.path, opts)) return true;
  if (at.command && commandMatches(scope.commands, at.command)) return true;
  if (at.text && taskMatches(scope.tasks, at.text)) return true;
  return false;
}
