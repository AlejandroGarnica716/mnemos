// Shared test helpers. Fake secrets are assembled at runtime so that no file in the repo
// contains a literal secret (the repo's ./check scans for them).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function tempProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mnemos-test-'));
}

export function clock(start = '2026-12-13T10:00:00.000Z') {
  let t = Date.parse(start);
  return () => new Date((t += 1000));
}

const rep = (s, n) => s.repeat(n);
export const FAKE = {
  anthropic: ['sk', 'ant', `api03${rep('Ab1', 12)}`].join('-'),
  github: `${'gh'}${'p_'}${rep('aB3', 12)}`,
  npm: `${'npm'}_${rep('xY7', 12)}`,
  aws: `${'AK'}${'IA'}${'ABCDEFGHIJKLMNOP'}`,
  slack: `${'xo'}${'xb'}-${rep('1234-', 3)}abcdef`,
  jwt: `${'ey'}J${rep('hbGciOi', 2)}.${'ey'}J${rep('zdWIiOi', 2)}.${rep('Sfl_Kxw', 2)}`,
  privateKey: `${'-----'}BEGIN RSA PRIVATE KEY${'-----'}\nMIIabc\n${'-----'}END RSA PRIVATE KEY${'-----'}`,
  urlWithCreds: `${'https'}://${'deploy'}:${'hunter22'}@${'example.com'}/repo.git`,
  bearer: `${'Bear'}er ${rep('Zx9_', 6)}`,
  highEntropy: 'q8ZtR2mX7vLp4KfW9sNb3HcJ6yDg1QeTa5Uo',
  clientSecret: 'Xk9~veryS3cretValue',
};
