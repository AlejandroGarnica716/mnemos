// The one secret filter. Every string Mnemos writes to disk goes through redactDeep() first.
// Rules: replace the secret, keep the shape ("--password [redacted]"), so a lesson stays readable.
// Redaction is idempotent: running it on its own output changes nothing.

export const REDACTED = '[redacted]';

// Key names whose values are secrets, in KEY=value, KEY: value and "key": "value" forms.
const SECRET_KEY = String.raw`[A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|connection[_-]?string|accountkey|sharedaccesskey|sas[_-]?token|client[_-]?secret)[A-Za-z0-9_.-]*`;

// CLI flags whose next argument is a secret (pac auth create --clientSecret, --password, -cs, ...).
const SECRET_FLAG = String.raw`--?(?:client-?secret|secret|password|passwd|pwd|token|api-?key|access-?key|certificate-?password|cs)`;

const RULES = [
  { name: 'private_key', re: /-{5}BEGIN [A-Z ]*PRIVATE KEY-{5}[\s\S]*?(?:-{5}END [A-Z ]*PRIVATE KEY-{5}|$)/g, to: REDACTED },
  { name: 'anthropic_or_openai_key', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g, to: REDACTED },
  { name: 'github_token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g, to: REDACTED },
  { name: 'npm_token', re: /\bnpm_[A-Za-z0-9]{30,}/g, to: REDACTED },
  { name: 'aws_access_key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, to: REDACTED },
  { name: 'slack_token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, to: REDACTED },
  { name: 'stripe_key', re: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g, to: REDACTED },
  { name: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}/g, to: REDACTED },
  { name: 'azure_client_secret', re: /[A-Za-z0-9_~.-]{3}\dQ~[A-Za-z0-9_~.-]{31,34}/g, to: REDACTED },
  { name: 'sas_signature', re: /([?&]sig=)(?!\[redacted\])[^&\s"']+/g, to: `$1${REDACTED}` },
  // "the password is Hunter22!": only values with a digit or symbol, so "password is required" stays.
  { name: 'password_in_prose', re: /\b(passw(?:or)?d|passphrase|pwd)(\s+(?:is|was)\s+)(?!\[redacted\])(?=[^\s"'.,;]*[\d!@#$%^&*])[^\s"'.,;]{6,}/gi, to: `$1$2${REDACTED}` },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, to: REDACTED },
  { name: 'url_credentials', re: /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, to: `$1${REDACTED}@` },
  { name: 'auth_header', re: /\b(Bearer|Basic)\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]{16,}/gi, to: `$1 ${REDACTED}` },
  { name: 'secret_flag', re: new RegExp(String.raw`(${SECRET_FLAG})(\s+|=)(?!\[redacted\])("[^"]*"|'[^']*'|[^\s"']+)`, 'gi'), to: `$1$2${REDACTED}` },
  { name: 'secret_assignment', re: new RegExp(String.raw`\b(${SECRET_KEY})(["']?\s*[:=]\s*)(?!["']?\[redacted\])("[^"]*"|'[^']*'|[^\s,;"'}]+)`, 'gi'), to: `$1$2${REDACTED}` },
];

function shannonEntropy(s) {
  const counts = {};
  for (const ch of s) counts[ch] = (counts[ch] || 0) + 1;
  let h = 0;
  for (const n of Object.values(counts)) { const p = n / s.length; h -= p * Math.log2(p); }
  return h;
}

// Long random-looking strings (keys nobody gave a name to). Mixed case + digits + high entropy:
// git SHAs, UUIDs and file paths don't qualify, because they are single-case or contain "/".
function redactHighEntropy(text, found) {
  return text.replace(/[A-Za-z0-9+_=-]{32,}/g, (m) => {
    if (!/[a-z]/.test(m) || !/[A-Z]/.test(m) || !/[0-9]/.test(m)) return m;
    if (shannonEntropy(m) < 4.2) return m;
    found.add('high_entropy_string');
    return REDACTED;
  });
}

// Values of environment variables with secret-looking names, wherever they appear verbatim.
function secretEnvValues(env) {
  if (!env) return [];
  const keyRe = new RegExp(`^${SECRET_KEY}$`, 'i');
  return Object.entries(env)
    .filter(([k, v]) => keyRe.test(k) && typeof v === 'string' && v.length >= 8)
    .map(([, v]) => v)
    .sort((a, b) => b.length - a.length);
}

/**
 * Redacts one string. Returns { text, findings } where findings lists the rule names that fired
 * (never the secret itself).
 */
export function redactString(input, { env = process.env } = {}) {
  if (typeof input !== 'string' || input === '') return { text: input, findings: [] };
  const found = new Set();
  let text = input;
  for (const value of secretEnvValues(env)) {
    if (text.includes(value)) { text = text.split(value).join(REDACTED); found.add('secret_env_value'); }
  }
  for (const rule of RULES) {
    rule.re.lastIndex = 0;
    const next = text.replace(rule.re, rule.to);
    if (next !== text) { found.add(rule.name); text = next; }
  }
  text = redactHighEntropy(text, found);
  return { text, findings: [...found] };
}

/** Redacts every string in a JSON-like value (objects, arrays, strings). Keys are left alone. */
export function redactDeep(value, opts = {}) {
  const found = new Set();
  const walk = (v) => {
    if (typeof v === 'string') { const r = redactString(v, opts); r.findings.forEach((f) => found.add(f)); return r.text; }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return { value: walk(value), findings: [...found] };
}

/** True if the text still holds something redaction would remove. */
export function containsSecret(text, opts = {}) {
  return redactString(String(text), opts).text !== String(text);
}
